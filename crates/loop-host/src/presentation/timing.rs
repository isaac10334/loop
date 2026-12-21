use serde::Serialize;
use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

/// Nearest-rank quantiles in microseconds, retaining the most recent 16,384
/// samples of each kind. A count of zero means no observation, not zero latency.
#[derive(Debug, Default, Serialize)]
pub struct Distribution {
    pub count: usize,
    pub p50: u64,
    pub p95: u64,
    pub p99: u64,
    pub max: u64,
}

#[derive(Default)]
struct Samples(VecDeque<u64>);

impl Samples {
    fn push(&mut self, duration: Duration) {
        if self.0.len() == 16_384 {
            self.0.pop_front();
        }
        self.0.push_back(duration.as_micros() as u64);
    }

    fn finish(mut self) -> Distribution {
        let data = self.0.make_contiguous();
        if data.is_empty() {
            return Distribution::default();
        }
        data.sort_unstable();
        let rank = |p: usize| data[(data.len() * p).div_ceil(100) - 1];
        Distribution {
            count: data.len(),
            p50: rank(50),
            p95: rank(95),
            p99: rank(99),
            max: rank(100),
        }
    }
}

#[derive(Default)]
pub(super) struct Timing {
    pub last_present: Option<Instant>,
    interval: Samples,
    cpu: Samples,
    acquire: Samples,
    response: Samples,
    missed: u64,
    streak: u64,
    longest: u64,
}

impl Timing {
    pub fn record(
        &mut self,
        now: Instant,
        period: Duration,
        acquire: Duration,
        cpu: Duration,
        event: Option<Instant>,
        warmup: bool,
    ) {
        let previous = self.last_present.replace(now);
        if warmup {
            return;
        }
        if let Some(previous) = previous {
            let interval = now - previous;
            self.interval.push(interval);
            if interval > period {
                self.missed += 1;
                self.streak += 1;
                self.longest = self.longest.max(self.streak);
            } else {
                self.streak = 0;
            }
        }
        self.cpu.push(cpu);
        self.acquire.push(acquire);
        if let Some(event) = event {
            self.response.push(now - event);
        }
    }

    pub fn finish(self, report: &mut super::Report) {
        report.interval_us = self.interval.finish();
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

    #[test]
    fn longest_streak_excludes_warmup_and_resets_on_an_exact_deadline() {
        let mut timing = Timing::default();
        let mut now = Instant::now();
        let period = Duration::from_micros(100);
        for (i, delta) in [0, 110, 110, 110, 110, 100, 110].into_iter().enumerate() {
            now += Duration::from_micros(delta);
            timing.record(now, period, Duration::ZERO, period, None, i < 3);
        }
        let mut report = super::super::Report::default();
        timing.finish(&mut report);
        assert_eq!(report.missed_deadlines, 3);
        assert_eq!(report.longest_miss_streak, 2);
    }

    #[test]
    fn excludes_warmup_and_counts_only_strictly_late_intervals() {
        let mut timing = Timing::default();
        let start = Instant::now();
        let period = Duration::from_micros(100);
        for i in [0, 100, 201] {
            timing.record(
                start + Duration::from_micros(i),
                period,
                Duration::ZERO,
                period,
                Some(start),
                i == 0,
            );
        }
        let mut report = super::super::Report::default();
        timing.finish(&mut report);
        assert_eq!(report.missed_deadlines, 1);
        assert_eq!(report.frame_cpu_us.count, 2);
        assert_eq!(report.interval_us.p50, 100);
        assert_eq!(report.interval_us.p99, 101);
        assert_eq!(report.input_to_present_us.max, 201);
    }
}
