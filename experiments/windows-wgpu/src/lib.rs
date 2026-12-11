//! Deterministic state for the experimental workload, shared by its two hosts.
//! This small fixture does not model GPU or filesystem permissions.
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const PHASE_PERIOD: i32 = 1_000_000;
pub const MAX_ADVANCE: i32 = 1_100;
pub const TRACE_CAPACITY: usize = 1_024;
pub const TRACE_BYTES: usize = 64 * 1024;
pub const BRUSH_BYTES: usize = 256;

pub const FIXTURE_BRUSH: &[u8] = include_bytes!("../fixtures/brush.json");
pub const FIXTURE_BRUSH_SHA256: &str =
    "63ac183eff4707b85e71e2738f37d206a691088bb50bcb764dde300c01b27f25";
pub const FIXTURE_TRACE: &[u8] = include_bytes!("../fixtures/trace.json");

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Scene {
    phase_milli: i32,
    paused: bool,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Command {
    Advance(i32),
    Pause(bool),
}

#[derive(Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Brush {
    gain: i32,
}

pub struct PinnedBrush {
    pub sha256: String,
    pub brush: Brush,
}

impl PinnedBrush {
    /// Check the bytes and bounds before handing a brush value to the fixture.
    pub fn read(bytes: &[u8], expected: &str) -> Result<Self> {
        ensure!(
            bytes.len() <= BRUSH_BYTES,
            "brush exceeds {BRUSH_BYTES} bytes"
        );
        let digest = sha256(bytes);
        ensure!(
            digest == expected,
            "brush SHA-256 mismatch: expected {expected}, found {digest}"
        );
        let brush: Brush = serde_json::from_slice(bytes)?;
        ensure!((1..=8).contains(&brush.gain), "brush gain must be in 1..=8");
        Ok(Self {
            sha256: digest,
            brush,
        })
    }
}

impl Scene {
    pub fn validate(self) -> Result<Self> {
        ensure!(
            (0..PHASE_PERIOD).contains(&self.phase_milli),
            "invalid checkpoint phase"
        );
        Ok(self)
    }

    pub fn paused(self) -> bool {
        self.paused
    }

    pub fn set_paused(&mut self, paused: bool) {
        self.paused = paused;
    }

    pub fn time(self) -> f32 {
        self.phase_milli as f32 / 1_000.
    }

    /// Invalid advances never change state, including while paused.
    pub fn apply(&mut self, brush: Brush, command: Command) -> Result<()> {
        match command {
            Command::Advance(delta) => {
                ensure!(
                    (-MAX_ADVANCE..=MAX_ADVANCE).contains(&delta),
                    "advance exceeds +/-{MAX_ADVANCE}"
                );
                if !self.paused {
                    self.phase_milli =
                        (self.phase_milli + brush.gain * delta).rem_euclid(PHASE_PERIOD);
                }
            }
            Command::Pause(paused) => self.paused = paused,
        }
        Ok(())
    }
}

pub fn trace(bytes: &[u8]) -> Result<Vec<Command>> {
    ensure!(
        bytes.len() <= TRACE_BYTES,
        "trace exceeds {TRACE_BYTES} bytes"
    );
    let commands: Vec<Command> = serde_json::from_slice(bytes)?;
    ensure!(
        commands.len() <= TRACE_CAPACITY,
        "trace exceeds {TRACE_CAPACITY} commands"
    );
    Ok(commands)
}

pub fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pinned_asset_changes_the_trace_and_pause_blocks_advance() -> Result<()> {
        let pinned = PinnedBrush::read(FIXTURE_BRUSH, &sha256(FIXTURE_BRUSH))?;
        let mut scene = Scene::default();
        for command in trace(FIXTURE_TRACE)? {
            scene.apply(pinned.brush, command)?;
        }
        assert_eq!(
            scene,
            Scene {
                phase_milli: 46,
                paused: false
            }
        );
        let before = scene;
        assert!(
            scene
                .apply(pinned.brush, Command::Advance(i32::MIN))
                .is_err()
        );
        assert_eq!(scene, before);
        assert!(PinnedBrush::read(br#"{"gain":8}"#, &pinned.sha256).is_err());
        Ok(())
    }

    #[test]
    fn each_trace_has_its_own_capacity() {
        let fill = format!("[{}]", vec![r#"{"advance":1}"#; TRACE_CAPACITY].join(","));
        assert_eq!(trace(fill.as_bytes()).unwrap().len(), TRACE_CAPACITY);
        assert_eq!(trace(fill.as_bytes()).unwrap().len(), TRACE_CAPACITY);
        let too_many = format!(
            "[{}]",
            vec![r#"{"advance":1}"#; TRACE_CAPACITY + 1].join(",")
        );
        assert!(trace(too_many.as_bytes()).is_err());
    }
}
