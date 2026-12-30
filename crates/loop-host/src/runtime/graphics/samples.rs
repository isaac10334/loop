use serde::Serialize;
use std::{collections::VecDeque, time::Duration};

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
pub(crate) struct Samples(VecDeque<u64>);

impl Samples {
    pub(crate) fn push(&mut self, duration: Duration) {
        if self.0.len() == 16_384 {
            self.0.pop_front();
        }
        self.0.push_back(duration.as_micros() as u64);
    }

    pub(crate) fn finish(mut self) -> Distribution {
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
