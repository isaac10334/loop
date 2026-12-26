//! Join CPU phases and authored GPU pass pairs by the recording's frame index.
//! Only the setup frame is excluded. No per-frame GPU synchronization here.
use super::{Row, Timeline};
use crate::game_host::{scene_gpu::Upload, sha256_bytes};
use anyhow::{Result, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use std::{fs, path::Path};
use windows_sys::Win32::System::{
    ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS},
    Threading::GetCurrentProcess,
};

pub(crate) fn summary(mut values: Vec<f64>) -> Value {
    if values.is_empty() {
        return Value::Null;
    }
    values.sort_by(f64::total_cmp);
    let at = |numerator: usize, denominator: usize| {
        let rank = (values.len() * numerator).div_ceil(denominator);
        round(values[rank.saturating_sub(1).min(values.len() - 1)])
    };
    json!({
        "p50": at(50, 100),
        "p95": at(95, 100),
        "p99": at(99, 100),
        "worst": round(*values.last().unwrap()),
    })
}

fn round(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::game_host) struct Work {
    pub input_at_ns: u64,
    pub cpu_present_at_ns: u64,
    pub set_input_ns: u64,
    pub step_ns: u64,
    pub step_fuel: u64,
    pub render_lift_ns: u64,
    pub render_fuel: u64,
    pub validate_ns: u64,
    pub pack_upload_ns: u64,
    pub wit_mesh_payload_bytes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream: Option<crate::game_host::scene::Payload>,
    pub upload: Upload,
    pub submit_ns: u64,
    pub guest_linear_peak_bytes: usize,
    pub working_set_bytes: Option<usize>,
    pub post_present_ns: u64,
    pub gpu_scene_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gpu_compute_ms: Option<f64>,
}

pub(in crate::game_host) fn working_set() -> Option<usize> {
    let mut counts = PROCESS_MEMORY_COUNTERS::default();
    let size = size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
    counts.cb = size;
    // SAFETY: the pseudo-handle is for this process only and isn't owned.
    // `counts` is a writable buffer of the exact size passed to Windows.
    let ok = unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut counts, size) };
    (ok != 0).then_some(counts.WorkingSetSize)
}

#[derive(Default)]
pub(in crate::game_host) struct Series {
    pub initial_upload: Upload,
    pub paced: bool,
    pub refresh_millihertz: Option<u32>,
    pub work: Vec<Work>,
    pub timestamp_queries: bool,
    pub field_summary: Option<Value>,
}

// Timestamps are relative to a recording bounded to 90 seconds. Compare
// against the rational schedule without rounding individual sample times.
fn late_by(ns: u64, slots: u64) -> bool {
    ns * 120 > slots * 1_000_000_000
}

#[test]
fn budget_does_not_difference_rounded_microseconds() {
    let inputs = [500_u64, 8_333_800, 16_667_100];
    for pair in inputs.windows(2) {
        assert!(!late_by(pair[1] - pair[0], 1));
    }
    assert!(late_by(8_333_334, 1));
    assert!(!late_by(25_000_000, 3));
    assert!(late_by(25_000_001, 3));
}

impl Series {
    pub(in crate::game_host) fn resolve(&mut self, times: Option<Vec<Option<f64>>>) -> Result<()> {
        if let Some(times) = times {
            ensure!(
                times.len() == self.work.len(),
                "E_PROFILE_GPU: timestamp pair count mismatch"
            );
            self.timestamp_queries = true;
            for (work, time) in self.work.iter_mut().zip(times) {
                work.gpu_scene_ms = time;
            }
        }
        Ok(())
    }

    pub(super) fn write(
        self,
        root: &Path,
        t: &Timeline,
        capture: bool,
        restored: bool,
    ) -> Result<Value> {
        let work = &self.work;
        let rows = &t.frames;
        ensure!(
            !work.is_empty() && work.len() == rows.len(),
            "E_PROFILE_INCOMPLETE: sample count mismatch"
        );
        let mut bytes = Vec::new();
        for (row, w) in rows.iter().zip(work) {
            #[derive(Serialize)]
            struct Line<'a> {
                #[serde(flatten)]
                row: &'a Row,
                work: &'a Work,
            }
            serde_json::to_writer(&mut bytes, &Line { row, work: w })?;
            bytes.push(b'\n');
        }
        fs::write(root.join("frames.jsonl"), &bytes)?;
        let us = |get: fn(&Row) -> u64| summary(rows.iter().map(|r| get(r) as f64 / 1e3).collect());
        let ns =
            |get: fn(&Work) -> u64| summary(work.iter().map(|w| get(w) as f64 / 1e6).collect());
        let times: Vec<_> = work.iter().filter_map(|w| w.gpu_scene_ms).collect();
        let missing = work.len() - times.len();
        let metrics = json!({
            "inputToPresent":us(|r|r.input_to_present_us),
            "betweenInputs":summary(rows.windows(2).map(|p|(p[1].input_at_us-p[0].input_at_us) as f64/1e3).collect()),
            "setInput":ns(|w|w.set_input_ns),"step":ns(|w|w.step_ns),
            "renderLift":ns(|w|w.render_lift_ns),"validate":ns(|w|w.validate_ns),
            "packUpload":ns(|w|w.pack_upload_ns),"acquire":us(|r|r.timing.acquire_us),
            "encodeSubmit":us(|r|r.timing.encode_submit_us),"submit":ns(|w|w.submit_ns),
            "copyPng":us(|r|r.timing.copy_png_us),
            "copyPngSampled": summary(rows.iter().filter(|r| r.png_sha256.is_some()).map(|r| r.timing.copy_png_us as f64 / 1e3).collect()),
            "presentCall":us(|r|r.timing.present_call_us),
            "postPresent":ns(|w|w.post_present_ns),"gpuScene":summary(times)
        });
        // The 8.33ms budget is CPU-side evidence only. Neither a successful
        // submit nor a surface present proves the monitor displayed a frame.
        // Work timestamps share a single clock. Do not difference the rounded
        // microsecond fields from the legacy interaction format.
        let over = |ns: u64| late_by(ns, 1);
        let mut report = json!({
            "schemaVersion":1,"adapter":t.adapter,"viewport":t.viewport,"capture":capture,
            "initial":t.initial,"restored":restored,"initialUpload":self.initial_upload,
            "frames":rows.len(),"finalStateSha256":t.final_state_sha256,"framesSha256":sha256_bytes(&bytes),
            "simulationMs":rows.last().unwrap().simulation_ms,
            "capturedFrames":rows.iter().filter(|r|r.png_sha256.is_some()).count(),
            // Recording aborts at the first skipped present; partial runs cannot publish.
            "skippedPresents":0,"droppedDisplayFrames":null,"timestampQueries":self.timestamp_queries,
            "missingGpuSamples":missing,"missingWorkingSetSamples":work.iter().filter(|w|w.working_set_bytes.is_none()).count(),
            "peakWorkingSetBytes":work.iter().filter_map(|w|w.working_set_bytes).max(),
            "guestLinearPeakBytes":work.iter().map(|w|w.guest_linear_peak_bytes).max(),
            "meshUpdates":work.iter().filter(|w|w.wit_mesh_payload_bytes>0).count(),
            "geometryBuffersCreated":work.iter().map(|w|w.upload.geometry_buffers_created).sum::<usize>(),
            "geometryBytes":work.iter().map(|w|(w.upload.vertex_bytes+w.upload.index_bytes) as u64).sum::<u64>(),
            "uniformBytes":work.iter().map(|w|w.upload.uniform_bytes).sum::<usize>(),
            "milliseconds":metrics
        });
        let gaps = work
            .windows(2)
            .map(|p| p[1].cpu_present_at_ns - p[0].cpu_present_at_ns)
            .collect::<Vec<_>>();
        let mut streak = 0;
        let longest = gaps
            .iter()
            .map(|&ns| {
                streak = if over(ns) { streak + 1 } else { 0 };
                streak
            })
            .max()
            .unwrap_or(0);
        report["milliseconds"]["betweenCpuPresents"] =
            summary(gaps.iter().map(|&ns| ns as f64 / 1e6).collect());
        let late = self.paced.then(|| {
            work.iter()
                .enumerate()
                .filter(|(i, w)| late_by(w.cpu_present_at_ns - work[0].input_at_ns, *i as u64 + 1))
                .count()
        });
        report["cpuBudget120Hz"] = json!({
            "paced":self.paced,"presentMode":"fifo","refreshMillihertz":self.refresh_millihertz,
            "presentIntervalOver":gaps.iter().filter(|&&ns|over(ns)).count(),"longestOverStreak":longest,
            "startupToFirstInputUs":rows[0].input_at_us,"startupToFirstCpuPresentUs":work[0].cpu_present_at_ns/1000,
            "lateScheduledPresents":late,
            "inputToPresentOver":work.iter().filter(|w|over(w.cpu_present_at_ns-w.input_at_ns)).count(),
            "betweenInputsOver":work.windows(2).filter(|p|over(p[1].input_at_ns-p[0].input_at_ns)).count(),
            "intervals":rows.len()-1
        });
        if let Some(probe) = self.field_summary {
            let batches = || work.iter().filter_map(|w| w.upload.field);
            let compute: Vec<_> = work.iter().filter_map(|w| w.gpu_compute_ms).collect();
            let dispatches = batches().filter(|b| b.changed_pages > 0).count();
            report["field"] = json!({
                "witBytes":batches().map(|b|b.wit_bytes).sum::<usize>(),
                "computePipelinesCreated":batches().map(|b|b.compute_pipelines_created).sum::<u32>(),
                "descriptorBytes":batches().map(|b|b.descriptor_bytes).sum::<usize>(),
                "generatedVertices":batches().map(|b|u64::from(b.generated_vertices)).sum::<u64>(),
                "workgroups":batches().map(|b|b.workgroups).sum::<u32>(),
                "dispatches":dispatches,"missingComputeSamples":dispatches-compute.len(),
                "gpuComputeMs":summary(compute),"finalProbe":probe,
                "peakGpuCapacityBytes":work.iter().map(|w|w.upload.retained_bytes).chain([self.initial_upload.retained_bytes]).max()
            });
        }
        if work[0].stream.is_some() {
            let payloads = || work.iter().filter_map(|w| w.stream);
            report["resident"] = json!({
                "witMeshBytes":work.iter().map(|w|w.wit_mesh_payload_bytes as u64).sum::<u64>(),
                "witPlacementBytes":payloads().map(|p|p.placement_bytes as u64).sum::<u64>(),
                "shadowCopyBytes":payloads().map(|p|p.copied_bytes as u64).sum::<u64>(),
                "peakShadowCapacityBytes":payloads().map(|p|p.retained_bytes).max(),
                "peakGpuCapacityBytes":work.iter().map(|w|w.upload.retained_bytes).chain([self.initial_upload.retained_bytes]).max(),
                "gpuPlacementBytes":work.iter().map(|w|w.upload.placement_bytes as u64).sum::<u64>(),
                "gpuBufferWrites":work.iter().map(|w|w.upload.buffer_writes).sum::<usize>(),
                "fullRebuilds":work.iter().filter(|w|w.upload.full_rebuild).count()
            });
        }
        fs::write(
            root.join("profile.json"),
            serde_json::to_vec_pretty(&report)?,
        )?;
        Ok(report)
    }
}
