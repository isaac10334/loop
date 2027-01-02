//! Host-only counters. Timestamp pairs share the program submission. A busy
//! mapping loses samples instead of delaying a frame or allocating another slot.
use super::{Command, Distribution, Samples, Session, checked};
use anyhow::{Result, ensure};
use std::{sync::mpsc::TryRecvError, time::Duration};

const PASSES: usize = 64;
const SLOTS: usize = 4;
const PAIR: u64 = 16;

pub(crate) fn timing_features(adapter: &wgpu::Adapter, enabled: bool) -> wgpu::Features {
    if enabled {
        adapter.features() & wgpu::Features::TIMESTAMP_QUERY
    } else {
        wgpu::Features::empty()
    }
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelineTiming {
    pub pipeline: usize,
    pub gpu_us: Distribution,
}

/// Host observations since timing was enabled. GPU values measure individual
/// pass boundaries. Waits measure CPU time, never physical display latency.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuTiming {
    pub timestamp_queries: bool,
    pub dropped_samples: u64,
    pub retired_slots: usize,
    pub query_bytes: u64,
    pub pipelines: Vec<PipelineTiming>,
    pub queue_wait_us: Distribution,
    pub submit_us: Distribution,
    pub upload_us: Distribution,
    pub frame_cpu_us: Distribution,
    pub present_wait_us: Option<Distribution>,
}

pub(super) struct Slot {
    queries: wgpu::QuerySet,
    resolve: wgpu::Buffer,
    staging: wgpu::Buffer,
    ids: Vec<u32>,
    pending: Option<super::readback::Mapping>,
}

impl Slot {
    fn new(device: &wgpu::Device) -> Self {
        let buffer = |usage| {
            device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("program timestamps"),
                size: PAIR * PASSES as u64,
                usage,
                mapped_at_creation: false,
            })
        };
        Self {
            queries: device.create_query_set(&wgpu::QuerySetDescriptor {
                label: Some("program timestamps"),
                ty: wgpu::QueryType::Timestamp,
                count: 2 * PASSES as u32,
            }),
            resolve: buffer(wgpu::BufferUsages::QUERY_RESOLVE | wgpu::BufferUsages::COPY_SRC),
            staging: buffer(wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ),
            ids: Vec::with_capacity(PASSES),
            pending: None,
        }
    }

    pub(super) fn stamp(&mut self, pipeline: u32) -> Option<(&wgpu::QuerySet, u32)> {
        let i = self.ids.len();
        if i == PASSES {
            return None;
        }
        self.ids.push(pipeline);
        Some((&self.queries, 2 * i as u32))
    }

    fn size(&self) -> u64 {
        self.ids.len() as u64 * PAIR
    }

    pub(super) fn resolve(&self, encoder: &mut wgpu::CommandEncoder) {
        encoder.resolve_query_set(
            &self.queries,
            0..2 * self.ids.len() as u32,
            &self.resolve,
            0,
        );
        encoder.copy_buffer_to_buffer(&self.resolve, 0, &self.staging, 0, self.size());
    }

    // A failed map can leave the buffer marked as mapped. Retire that slot
    // rather than repeatedly selecting it ahead of healthy slots.
    fn collect(&mut self, period: f64, samples: &mut [Samples]) -> Option<u64> {
        let Some(rx) = &self.pending else {
            return Some(0);
        };
        let mut dropped = self.ids.len() as u64;
        match rx.try_recv() {
            Err(TryRecvError::Empty) => return Some(0),
            Ok(Ok(())) => {
                if let Ok(bytes) = self.staging.get_mapped_range(..self.size()) {
                    dropped = record(&self.ids, &bytes, period, samples);
                }
                self.staging.unmap();
            }
            _ => return None,
        }
        self.ids.clear();
        self.pending = None;
        Some(dropped)
    }
}

fn record(ids: &[u32], bytes: &[u8], period: f64, samples: &mut [Samples]) -> u64 {
    let mut dropped = 0;
    for (&id, pair) in ids.iter().zip(bytes.as_chunks::<16>().0) {
        let tick = |b: &[u8]| u64::from_le_bytes(b.try_into().unwrap());
        let Some(ticks) = tick(&pair[8..]).checked_sub(tick(&pair[..8])) else {
            dropped += 1;
            continue;
        };
        samples[id as usize].push(Duration::from_nanos((ticks as f64 * period).round() as u64));
    }
    dropped
}

pub(in crate::runtime) struct Recorder {
    pub(in crate::runtime) active: bool,
    slots: Vec<Slot>,
    supported: bool,
    period: f64,
    samples: Vec<Samples>,
    dropped: u64,
    bytes: u64,
    pub(super) wait: Samples,
    pub(super) submit: Samples,
    upload: Samples,
    pub(in crate::runtime) cpu: Samples,
    present: Option<Samples>,
}

fn skipped(count: usize, available: bool) -> u64 {
    count.saturating_sub(if available { PASSES } else { 0 }) as u64
}

// Preserve the original total even if a submission left stamped IDs without
// a mapping. Only outstanding callbacks can still return a late sample.
fn finish_counts(dropped: u64, slots: impl Iterator<Item = (usize, bool)>) -> (u64, u64) {
    slots.fold((dropped, 0), |(total, pending), (pairs, waiting)| {
        let pairs = pairs as u64;
        (total + pairs, pending + if waiting { pairs } else { 0 })
    })
}

impl Recorder {
    fn poll(&mut self, device: &wgpu::Device) -> Result<()> {
        if self.slots.iter().any(|s| s.pending.is_some()) {
            device.poll(wgpu::PollType::Poll)?;
            self.slots.retain_mut(|slot| {
                let losses = slot.collect(self.period, &mut self.samples);
                self.dropped += losses.unwrap_or(slot.ids.len() as u64);
                losses.is_some()
            });
        }
        Ok(())
    }

    pub(super) fn begin(
        &mut self,
        device: &wgpu::Device,
        commands: &[Command],
    ) -> Result<(Option<&mut Slot>, &mut Samples)> {
        self.poll(device)?;
        let count = commands
            .iter()
            .filter(|cmd| !matches!(cmd, Command::Write { .. } | Command::Copy { .. }))
            .count();
        let slot = if count == 0 {
            None
        } else {
            self.slots.iter_mut().find(|s| s.pending.is_none())
        };
        self.dropped += skipped(count, slot.is_some());
        Ok((slot, &mut self.upload))
    }

    pub(super) fn submitted(&mut self, device: &wgpu::Device) -> Result<()> {
        if let Some(slot) = self
            .slots
            .iter_mut()
            .find(|s| s.pending.is_none() && !s.ids.is_empty())
        {
            self.bytes += slot.size();
            slot.pending = Some(checked(device, || {
                super::readback::map_read(&slot.staging, slot.size())
            })?);
        }
        Ok(())
    }
}

impl Session {
    pub(crate) fn start_timing(&mut self, windowed: bool) -> Result<()> {
        ensure!(
            self.program.version == 1,
            "E_GPU_TIMING: requires Program v1"
        );
        let period = f64::from(self.queue.get_timestamp_period());
        let supported = self
            .device
            .features()
            .contains(wgpu::Features::TIMESTAMP_QUERY)
            && period.is_finite()
            && period > 0.;
        let slots = if supported {
            checked(&self.device, || {
                (0..SLOTS).map(|_| Slot::new(&self.device)).collect()
            })?
        } else {
            vec![]
        };
        self.timing = Some(Box::new(Recorder {
            active: true,
            supported,
            slots,
            period,
            samples: (0..self.passes.len()).map(|_| Samples::default()).collect(),
            dropped: 0,
            bytes: 0,
            wait: Samples::default(),
            submit: Samples::default(),
            upload: Samples::default(),
            cpu: Samples::default(),
            present: windowed.then(Samples::default),
        }));
        Ok(())
    }

    #[cfg(all(windows, feature = "presentation"))]
    pub(crate) fn measure_frame(&mut self, active: bool) {
        if let Some(t) = self.timing.as_mut() {
            t.active = active;
        }
    }

    #[cfg(all(windows, feature = "presentation"))]
    pub(crate) fn record_present(&mut self, duration: Duration) {
        if let Some(samples) = self
            .timing
            .as_mut()
            .filter(|t| t.active)
            .and_then(|t| t.present.as_mut())
        {
            samples.push(duration);
        }
    }

    pub(in crate::runtime) fn finish_timing(&mut self) -> Result<Option<(GpuTiming, u64)>> {
        let Some(mut t) = self.timing.take() else {
            return Ok(None);
        };
        t.poll(&self.device)?;
        let (dropped_samples, pending_samples) = finish_counts(
            t.dropped,
            t.slots
                .iter()
                .map(|slot| (slot.ids.len(), slot.pending.is_some())),
        );
        let timing = GpuTiming {
            timestamp_queries: t.supported,
            retired_slots: if t.supported {
                SLOTS - t.slots.len()
            } else {
                0
            },
            dropped_samples,
            query_bytes: t.bytes,
            pipelines: t
                .samples
                .into_iter()
                .enumerate()
                .map(|(pipeline, s)| PipelineTiming {
                    pipeline,
                    gpu_us: s.finish(),
                })
                .collect(),
            queue_wait_us: t.wait.finish(),
            submit_us: t.submit.finish(),
            upload_us: t.upload.finish(),
            frame_cpu_us: t.cpu.finish(),
            present_wait_us: t.present.map(Samples::finish),
        };
        Ok(Some((timing, pending_samples)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::graphics::{Budget, Program};

    #[test]
    fn ordered_pairs_use_device_period_and_reject_reversed_ticks() {
        let bytes: Vec<_> = [10u64, 2010, 100, 600, 20, 19, 0, 4000]
            .into_iter()
            .flat_map(u64::to_le_bytes)
            .collect();
        let mut samples = [Samples::default(), Samples::default()];
        assert_eq!(record(&[1, 0, 0, 1], &bytes, 2., &mut samples), 1);
        let [a, b] = samples.map(Samples::finish);
        assert_eq!((a.count, a.p50), (1, 1));
        assert_eq!((b.count, b.p50, b.max), (2, 4, 8));
    }

    #[test]
    fn unavailable_slots_and_pass_limit_count_individual_losses() {
        assert_eq!(skipped(0, false), 0);
        assert_eq!(skipped(72, false), 72);
        assert_eq!(skipped(72, true), 8);
        assert_eq!(skipped(64, true), 0);
    }

    #[test]
    fn pending_is_a_subset_of_total_losses_in_pass_pairs() {
        // No timestamp support: every pass was skipped, no callback pending.
        assert_eq!(
            finish_counts(skipped(72, false), std::iter::empty()),
            (72, 0)
        );
        // Already lost: eight over the batch cap and three in a retired slot.
        // Two in-flight mappings hold six pairs. The idle slot adds nothing.
        let slots = [(4, true), (0, false), (2, true)];
        assert_eq!(
            finish_counts(skipped(72, true) + 3, slots.into_iter()),
            (17, 6)
        );
        assert_eq!(finish_counts(0, [(2, false)].into_iter()), (2, 0));
    }

    #[test]
    #[ignore = "requires live Vulkan"]
    fn opt_in_and_fallback_preserve_command_and_readback_counts() -> Result<()> {
        let program: Program = serde_json::from_str(
            include_str!("README.md")
                .split("```json")
                .nth(1)
                .unwrap()
                .split("```")
                .next()
                .unwrap(),
        )?;
        for request in [false, true] {
            let mut session = if request {
                Session::timed(&program, Budget::default())?
            } else {
                let mut session = Session::new(&program, Budget::default())?;
                assert!(session.finish_timing()?.is_none());
                session.start_timing(false)?;
                session
            };
            assert!(session.read_rgba8().is_err());
            let draw = Command::Draw {
                pipeline: 0,
                vertices: 3,
                instances: 1,
            };
            // Simulate a failed callback before any real queries. Retiring
            // this slot must not affect the pending count.
            let recorder = session.timing.as_mut().unwrap();
            if let Some(slot) = recorder.slots.first_mut() {
                let (tx, rx) = std::sync::mpsc::channel();
                tx.send(Err(wgpu::BufferAsyncError)).unwrap();
                slot.pending = Some(rx);
                slot.ids.push(0);
            }
            // Keep another callback unresolved while the remaining slots
            // service real draws. Its two pairs must still be pending at finish.
            let (held, rx) = std::sync::mpsc::channel();
            if let Some(slot) = recorder.slots.get_mut(1) {
                slot.pending = Some(rx);
                slot.ids.extend([0, 0]);
            }
            let commands = vec![draw; 65];
            for _ in 0..10 {
                session.submit(&commands)?;
            }
            let (timing, pending) = session.finish_timing()?.unwrap();
            drop(held);
            assert!(session.finish_timing()?.is_none());
            assert_eq!(session.stats().readback_bytes, 0);
            assert_eq!(session.stats().submissions, 10);
            assert_eq!(timing.submit_us.count, 10);
            assert!(timing.present_wait_us.is_none());
            let collected = timing.pipelines[0].gpu_us.count as u64;
            assert_eq!(
                timing.dropped_samples + collected,
                650 + if timing.timestamp_queries { 3 } else { 0 }
            );
            if timing.timestamp_queries {
                assert!(pending >= 2 && pending + 11 <= timing.dropped_samples);
                assert_eq!(timing.retired_slots, 1);
                assert!(request && collected > 0 && timing.dropped_samples >= 11);
                assert!(timing.query_bytes <= 10 * 64 * PAIR);
            } else {
                assert_eq!((timing.query_bytes, collected, pending), (0, 0, 0));
            }
        }
        Ok(())
    }
}
