//! Finite keyboard snapshots for linked applications. One guest call per tick.
use super::Input;
use anyhow::{Result, ensure};
use serde::Serialize;
use std::collections::BTreeMap;

const HZ: u64 = 120;

pub struct Schedule {
    frames: u64,
    keys: BTreeMap<u64, Vec<String>>,
    sha256: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub sha256: String,
    pub tick_hz: u64,
    pub ticks: u64,
    pub key_samples: u64,
    pub presses: u64,
    pub releases: u64,
}

impl Schedule {
    /// Validate before launching. Preserve the caller's key order within each tick.
    pub fn new(
        frames: u64,
        samples: impl IntoIterator<Item = (u64, String)>,
        expected: Option<&str>,
    ) -> Result<Self> {
        ensure!(
            (1..=100_000).contains(&frames),
            "E_INPUT_SCHEDULE: invalid frame limit"
        );
        let mut keys = BTreeMap::<_, Vec<_>>::new();
        for (index, (tick, key)) in samples.into_iter().enumerate() {
            ensure!(
                index < 100_000 && tick < frames && (1..=128).contains(&key.len()),
                "E_KEY_AT: invalid tick, key or sample limit"
            );
            let row = keys.entry(tick).or_default();
            ensure!(
                row.len() < 256 && !row.contains(&key),
                "E_KEY_AT: duplicate or excess key"
            );
            row.push(key);
        }
        let sha256 =
            crate::profile::digest(&serde_json::to_vec(&("loop.keys.v1", HZ, frames, &keys))?);
        ensure!(
            expected.is_none_or(|pin| pin == sha256),
            "E_INPUT_TRACE: schedule digest mismatch"
        );
        Ok(Self {
            frames,
            keys,
            sha256,
        })
    }

    pub fn frames(&self) -> u64 {
        self.frames
    }

    /// Use the instance sequence, independent of surface retries and missed presentation slots.
    pub fn apply(&self, input: &mut Input) -> Result<()> {
        ensure!(input.sequence < self.frames, "E_INPUT_SCHEDULE: exhausted");
        input.elapsed_us = input.sequence * 1_000_000 / HZ;
        input.keys = self.keys.get(&input.sequence).cloned().unwrap_or_default();
        input.pointer = None;
        Ok(())
    }

    /// Count only the completed prefix. A held key at shutdown has no synthetic up edge.
    pub fn delivery(self, ticks: u64) -> Delivery {
        let mut key_samples = 0;
        let mut presses = 0;
        let mut releases = 0;
        for (&tick, row) in self.keys.range(..ticks) {
            key_samples += row.len() as u64;
            let previous = tick.checked_sub(1).and_then(|t| self.keys.get(&t));
            let next = self.keys.get(&(tick + 1));
            for key in row {
                presses += u64::from(previous.is_none_or(|r| !r.contains(key)));
                releases += u64::from(tick + 1 < ticks && next.is_none_or(|r| !r.contains(key)));
            }
        }
        Delivery {
            sha256: self.sha256,
            tick_hz: HZ,
            ticks,
            key_samples,
            presses,
            releases,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finite_snapshots_replace_live_data_and_count_only_completed_edges() -> Result<()> {
        let samples = [
            (0, "B".into()),
            (1, "B".into()),
            (1, "A".into()),
            (3, "B".into()),
        ];
        let schedule = Schedule::new(4, samples.clone(), None)?;
        let mut input = Input {
            sequence: 1,
            width: 8,
            height: 8,
            keys: vec!["live".into()],
            pointer: Some((1., 2.)),
            checkpoint: Some(vec![7]),
            elapsed_us: 99,
        };
        schedule.apply(&mut input)?;
        assert_eq!(input.keys, ["B", "A"]);
        assert_eq!(
            (input.elapsed_us, input.pointer, input.checkpoint.as_deref()),
            (8333, None, Some(&[7u8][..]))
        );
        input.sequence = 2;
        schedule.apply(&mut input)?;
        assert!(input.keys.is_empty());
        assert_eq!(input.elapsed_us, 16666);
        input.sequence = 4;
        assert!(schedule.apply(&mut input).is_err());
        let partial = Schedule::new(4, samples.clone(), Some(&schedule.sha256))?.delivery(2);
        assert_eq!(
            (partial.key_samples, partial.presses, partial.releases),
            (3, 2, 0)
        );
        assert!(Schedule::new(5, samples, Some(&schedule.sha256)).is_err());
        let full = schedule.delivery(4);
        assert_eq!((full.key_samples, full.presses, full.releases), (4, 3, 2));
        Ok(())
    }

    #[test]
    fn invalid_samples_fail_before_launch() {
        for row in [
            vec![(1, "X".into())],
            vec![(0, String::new())],
            vec![(0, "x".repeat(129))],
            vec![(0, "A".into()), (0, "A".into())],
            (0..257).map(|i| (0, i.to_string())).collect(),
        ] {
            assert!(Schedule::new(1, row, None).is_err());
        }
    }
}
