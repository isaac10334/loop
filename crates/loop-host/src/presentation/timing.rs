use crate::runtime::graphics::Samples;
use std::time::{Duration, Instant};

/// Fixed-phase, rational schedule. A late wake may use the remainder of the
/// current slot; elapsed whole slots are counted, never replayed in a burst.
pub(super) struct Cadence {
    epoch: Instant,
    hz: u32,
    slot: u64,
}

impl Cadence {
    pub fn new(epoch: Instant, hz: u32) -> Self {
        Self { epoch, hz, slot: 0 }
    }

    pub fn due(&self) -> Instant {
        self.at(self.slot)
    }

    fn at(&self, slot: u64) -> Instant {
        let ns = (u128::from(slot) * 1_000_000_000).div_ceil(u128::from(self.hz));
        self.epoch + Duration::from_nanos(ns as u64)
    }

    pub fn advance(&mut self, now: Instant) -> u64 {
        let current = ((now - self.epoch).as_nanos() * u128::from(self.hz) / 1_000_000_000) as u64;
        self.slot += 1;
        let skipped = current.saturating_sub(self.slot);
        self.slot += skipped;
        skipped
    }
}

pub(super) struct Frame {
    pub start: Instant,
    pub acquired: Instant,
    pub presented: Instant,
    pub event: Option<Instant>,
    pub capture: Option<Duration>,
}

#[derive(Default)]
pub(super) struct Timing {
    pub last_present: Option<Instant>,
    interval: Samples,
    pub(super) intervals_ns: Option<Vec<u64>>,
    cpu: Samples,
    acquire: Samples,
    response: Samples,
    jitter: Samples,
    start_late: Samples,
    capture: Samples,
    misses_by_schedule: u64,
    missed: u64,
    streak: u64,
    longest: u64,
}

impl Timing {
    pub fn record(&mut self, clock: &Cadence, frame: Frame, warmup: bool) {
        let now = frame.presented;
        let previous = self.last_present.replace(now);
        if warmup {
            return;
        }
        self.misses_by_schedule += u64::from(now > clock.at(clock.slot + 1));
        self.start_late.push(frame.start - clock.due());
        if let Some(duration) = frame.capture {
            self.capture.push(duration);
        }
        if let Some(previous) = previous {
            let period = Duration::from_secs_f64(1.0 / f64::from(clock.hz));
            let interval = now - previous;
            self.jitter.push(interval.abs_diff(period));
            self.interval.push(interval);
            if let Some(raw) = &mut self.intervals_ns {
                raw.push(interval.as_nanos() as u64);
            }
            if interval > period {
                self.missed += 1;
                self.streak += 1;
                self.longest = self.longest.max(self.streak);
            } else {
                self.streak = 0;
            }
        }
        self.cpu.push(now - frame.acquired);
        self.acquire.push(frame.acquired - frame.start);
        if let Some(event) = frame.event {
            self.response.push(now - event);
        }
    }

    pub fn finish(self, report: &mut super::Report) {
        report.interval_us = self.interval.finish();
        report.jitter_us = self.jitter.finish();
        report.capture_us = self.capture.finish();
        report.start_late_us = self.start_late.finish();
        report.scheduled_misses = self.misses_by_schedule;
        report.frame_cpu_us = self.cpu.finish();
        report.acquire_us = self.acquire.finish();
        report.input_to_present_us = self.response.finish();
        report.missed_deadlines = self.missed;
        report.longest_miss_streak = self.longest;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn measure(intervals: &[u64], warmup: usize) -> super::super::Report {
        let mut timing = Timing::default();
        let epoch = Instant::now();
        let mut clock = Cadence::new(epoch, 1000);
        let mut now = epoch;
        for (i, &us) in intervals.iter().enumerate() {
            now += Duration::from_micros(us);
            let start = clock.due();
            assert!(start <= now);
            timing.record(
                &clock,
                Frame {
                    start,
                    acquired: start,
                    presented: now,
                    event: Some(epoch),
                    capture: Some(Duration::from_micros(7)),
                },
                i < warmup,
            );
            clock.advance(now);
        }
        let mut report = super::super::Report::default();
        timing.finish(&mut report);
        report
    }

    #[test]
    fn measure_presentation_retains_unsorted_nanoseconds_across_stalls() {
        let mut timing = Timing::default();
        assert!(timing.intervals_ns.is_none());
        timing.intervals_ns = Some(Vec::with_capacity(3));
        let epoch = Instant::now();
        let mut clock = Cadence::new(epoch, 1000);
        let mut now = epoch;
        for ns in [0, 1_000_123, 52_000_456, 1_000_001] {
            now += Duration::from_nanos(ns);
            let start = clock.due();
            timing.record(
                &clock,
                Frame {
                    start,
                    acquired: start,
                    presented: now,
                    event: None,
                    capture: None,
                },
                false,
            );
            clock.advance(now);
        }
        assert_eq!(
            timing.intervals_ns.take().unwrap(),
            [1_000_123, 52_000_456, 1_000_001]
        );
        let mut report = super::super::Report::default();
        timing.finish(&mut report);
        assert_eq!(report.interval_us.count, 3);
        assert_eq!(report.interval_us.max, 52_000);
    }

    #[test]
    fn rational_phase_survives_stalls_without_a_catch_up_loop() {
        let epoch = Instant::now();
        let mut clock = Cadence::new(epoch, 120);
        assert_eq!(clock.advance(epoch + Duration::from_millis(25)), 2);
        assert_eq!(clock.due(), epoch + Duration::from_millis(25));
        assert_eq!(clock.advance(clock.due()), 0);
        assert_eq!(clock.due(), epoch + Duration::from_nanos(33_333_334));
        assert_eq!(clock.at(120), epoch + Duration::from_secs(1));
    }

    #[test]
    fn longest_streak_excludes_warmup_and_resets_on_an_exact_deadline() {
        let report = measure(&[0, 1100, 1100, 1100, 1100, 1000, 1100], 3);
        assert_eq!(report.missed_deadlines, 3);
        assert_eq!(report.longest_miss_streak, 2);
    }

    #[test]
    fn excludes_warmup_and_counts_only_strictly_late_intervals() {
        let report = measure(&[0, 1000, 1001], 1);
        assert_eq!(report.missed_deadlines, 1);
        assert_eq!(report.scheduled_misses, 0);
        assert_eq!(report.frame_cpu_us.count, 2);
        assert_eq!(report.interval_us.p50, 1000);
        assert_eq!(report.interval_us.p99, 1001);
        assert_eq!(report.jitter_us.max, 1);
        assert_eq!(report.input_to_present_us.max, 2001);
        assert_eq!(report.capture_us.count, 2);
        assert_eq!(measure(&[0, 2000], 1).scheduled_misses, 0);
        assert_eq!(measure(&[0, 2001], 1).scheduled_misses, 1);
    }
}
