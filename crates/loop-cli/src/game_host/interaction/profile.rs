//! Join CPU phases and authored GPU pass pairs by the recording's frame index.
//! Only the setup frame is excluded. No per-frame GPU synchronization here.
use super::{Row, Timeline};
use crate::game_host::{scene_gpu::Upload, sha256_bytes, window_metrics::summary};
use anyhow::{Result, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use std::{fs, path::Path};
use windows_sys::Win32::System::{
    ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS},
    Threading::GetCurrentProcess,
};

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::game_host) struct Work {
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
        let budget_us = 1_000_000.0 / 120.;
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
        let present = |r: &Row| r.input_at_us + r.input_to_present_us;
        let gaps = rows
            .windows(2)
            .map(|p| present(&p[1]) - present(&p[0]))
            .collect::<Vec<_>>();
        let mut streak = 0;
        let longest = gaps
            .iter()
            .map(|&us| {
                streak = if us as f64 > budget_us { streak + 1 } else { 0 };
                streak
            })
            .max()
            .unwrap_or(0);
        report["milliseconds"]["betweenCpuPresents"] =
            summary(gaps.iter().map(|&us| us as f64 / 1e3).collect());
        report["cpuBudget120Hz"] = json!({
            "paced":self.paced,"presentMode":"fifo","refreshMillihertz":self.refresh_millihertz,
            "presentIntervalOver":gaps.iter().filter(|&&us|us as f64>budget_us).count(),"longestOverStreak":longest,
            "startupToFirstInputUs":rows[0].input_at_us,"startupToFirstCpuPresentUs":present(&rows[0]),
            "lateScheduledPresents":self.paced.then(||rows.iter().enumerate().filter(|(i,r)|(present(r)-rows[0].input_at_us)*120>(*i as u64+1)*1_000_000).count()),
            "inputToPresentOver":rows.iter().filter(|r|r.input_to_present_us as f64>budget_us).count(),
            "betweenInputsOver":rows.windows(2).filter(|p|(p[1].input_at_us-p[0].input_at_us) as f64>budget_us).count(),
            "intervals":rows.len()-1
        });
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
