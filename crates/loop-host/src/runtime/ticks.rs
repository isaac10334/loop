//! Finite replay for trusted embedders. This consumes recorded data only. It
//! never polls devices, requests capture or grants a guest access to input.
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::time::Duration;

pub const HZ: u64 = 120;
const SECOND: u128 = 1_000_000_000;
const MAX_STEPS: u128 = 8;

/// App-defined action IDs and signed raw counts. Focus/capture are recorded
/// transitions, never authorization. Preserve source order even at equal times.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Change {
    Button { action: u16, down: bool },
    Look { dx: i32, dy: i32 },
    Focus(bool),
    Capture(bool),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Event {
    /// Simulation time since trace start, excluding pauses and dropped wall time.
    pub us: u64,
    pub change: Change,
}

impl Event {
    fn tick(&self) -> u128 {
        u128::from(self.us) * u128::from(HZ) / 1_000_000
    }
}

pub struct Replay {
    events: Vec<Event>,
    cursor: usize,
    next: u64,
    end: u64,
    phase: u128,
}

pub struct Presentation {
    pub steps: u64,
    /// Discarded wall time in whole 1/120 s units. No trace ticks are skipped.
    pub dropped: u128,
    /// For blending the previous and current snapshots in the renderer only.
    pub alpha: f64,
}

impl Replay {
    /// Start at a tick boundary with the application's matching state, including
    /// held actions and focus. Pin the trace and checkpoint together externally.
    pub fn new(end: u64, next: u64, events: Vec<Event>) -> Result<Self> {
        ensure!(
            (1..=100_000).contains(&end) && next <= end,
            "invalid tick range"
        );
        ensure!(events.len() <= 100_000, "too many input events");
        let mut count = 0;
        let mut last = None::<Event>;
        for event in &events {
            ensure!(
                last.is_none_or(|prior| event.us >= prior.us) && event.tick() < u128::from(end),
                "invalid event time"
            );
            if last.is_some_and(|prior| prior.tick() != event.tick()) {
                count = 0;
            }
            count += 1;
            ensure!(count <= 256, "too many events in one tick");
            last = Some(*event);
        }
        let cursor = events.partition_point(|event| event.tick() < u128::from(next));
        Ok(Self {
            events,
            cursor,
            next,
            end,
            phase: 0,
        })
    }

    pub fn next_tick(&self) -> u64 {
        self.next
    }

    /// Supply consecutive wall intervals. Split at pause transitions. A paused
    /// interval freezes both the fractional phase and the event cursor.
    pub fn advance(
        &mut self,
        elapsed: Duration,
        paused: bool,
        mut step: impl FnMut(u64, &[Event]),
    ) -> Presentation {
        let mut dropped = 0;
        let before = self.next;
        if !paused && self.next < self.end {
            self.phase += elapsed.as_nanos() * u128::from(HZ);
            let due = self.phase / SECOND;
            self.phase %= SECOND;
            dropped = due.saturating_sub(MAX_STEPS);
            for _ in 0..due.min(MAX_STEPS).min(u128::from(self.end - self.next)) {
                let start = self.cursor;
                while self
                    .events
                    .get(self.cursor)
                    .is_some_and(|event| event.tick() == u128::from(self.next))
                {
                    self.cursor += 1;
                }
                step(self.next, &self.events[start..self.cursor]);
                self.next += 1;
            }
        }
        Presentation {
            steps: self.next - before,
            dropped,
            alpha: self.phase as f64 / SECOND as f64,
        }
    }
}

#[cfg(test)]
pub(crate) mod tests;
