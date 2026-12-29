//! Bounded, schema-tagged logical state. The CLI restores only into a fresh
//! instance, then checks the exact round trip before exposing it to a viewport.
use super::{GameComponentRuntime, SceneState, scene::checkpoint_v1};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Logical {
    pub schema: String,
    pub version: u32,
    pub bytes: Vec<u8>,
}
impl Logical {
    pub(super) fn check(&self) -> Result<()> {
        ensure!(
            (1..=64).contains(&self.schema.len())
                && self
                    .schema
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric()
                        || matches!(b, b'.' | b'/' | b':' | b'_' | b'-'))
                && self.version > 0,
            "E_SAVE_SCHEMA: invalid schema identifier or version"
        );
        // Worst-case JSON array of 4-digit tokens incl. comma fits the same
        // 64 KiB bounded checkpoint file with space for scope and metadata.
        ensure!(
            self.bytes.len() <= 12 * 1024,
            "E_SAVE_QUOTA: logical state exceeds 12 KiB"
        );
        Ok(())
    }
}
impl super::ScopedCheckpoint {
    pub(super) fn encode(&self) -> Result<Vec<u8>> {
        // Preserve existing v1 files byte for byte. A pretty-printed JSON byte
        // array can exceed the reader's limit despite a legal logical payload.
        let bytes = if let Some(payload) = &self.scene.logical {
            payload.check()?;
            serde_json::to_vec(self)?
        } else {
            serde_json::to_vec_pretty(self)?
        };
        ensure!(
            bytes.len() <= 64 * 1024,
            "E_SAVE_QUOTA: checkpoint file exceeds 64 KiB"
        );
        Ok(bytes)
    }
}

impl GameComponentRuntime {
    // Charge this to the same operation as its scalar snapshot. Extending a
    // checkpoint does not grant an extra simulation step or restore budget.
    pub(super) fn complete_scene(&mut self, mut scene: SceneState) -> Result<SceneState> {
        if let Some(save) = &self.save {
            let checkpoint_v1::Payload {
                schema,
                version,
                bytes,
            } = save
                .call_save_logical(&mut self.store)
                .map_err(|e| anyhow::anyhow!("save logical: {e:#}"))?;
            let state = Logical {
                schema,
                version,
                bytes,
            };
            state.check()?;
            // save-logical runs *after* the scalar snapshot. Check again using
            // the same budget; never pair stale scalars with a fresh payload.
            let after: SceneState = self
                .instance
                .loopkit_game_simulation()
                .call_snapshot(&mut self.store)
                .map_err(|e| anyhow::anyhow!("snapshot after logical save: {e:#}"))?
                .into();
            ensure!(
                after == scene,
                "E_SAVE_ROUNDTRIP: logical save changed simulation state"
            );
            scene.logical = Some(state);
        }
        Ok(scene)
    }
    pub(super) fn load_logical(&mut self, payload: Option<Logical>) -> Result<()> {
        ensure!(
            self.save.is_some() == payload.is_some(),
            "E_SAVE_SCHEMA: logical payload and Component export disagree"
        );
        if let (Some(save), Some(data)) = (&self.save, payload) {
            data.check()?;
            let Logical {
                schema,
                version,
                bytes,
            } = data;
            save.call_load_logical(
                &mut self.store,
                &checkpoint_v1::Payload {
                    schema,
                    version,
                    bytes,
                },
            )
            .map_err(|e| anyhow::anyhow!("load logical: {e:#}"))?
            .map_err(|e| anyhow::anyhow!("E_SAVE_REJECTED: {e}"))?;
        }
        Ok(())
    }
}

#[test]
fn legacy_checkpoints_preserve_wire_bytes_and_scene_digests() -> Result<()> {
    // Frozen replay files: pretty scalar v1 and compact logical v2.
    let scalar = br#"{
  "version": 1,
  "scope": "sandbox",
  "componentSha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "brushSha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
  "scene": {
    "tick": 17,
    "phaseMilli": 250,
    "paused": false,
    "speedMilli": 1000,
    "markerOffsetMilli": -32,
    "gain": 4,
    "showDetails": true
  },
  "stateSha256": "927cbcec2c5e60454656aaa23b2b0cf099836b29113b55a60eab1fb28254f791"
}"#;
    let logical = concat!(
        r#"{"version":2,"scope":"sandbox","#,
        r#""componentSha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","#,
        r#""brushSha256":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","#,
        r#""scene":{"tick":17,"phaseMilli":250,"paused":false,"#,
        r#""speedMilli":1000,"markerOffsetMilli":-32,"gain":4,"showDetails":true,"#,
        r#""logical":{"schema":"sample:field","version":1,"bytes":[0,128,255]}},"#,
        r#""stateSha256":"3bb86d205815825e477d9892915f2029c9413089750ab1c43fa8da70c2235a31"}"#,
    );
    for bytes in [scalar.as_slice(), logical.as_bytes()] {
        let saved: super::ScopedCheckpoint = serde_json::from_slice(bytes)?;
        assert_eq!(saved.version, saved.scene.checkpoint_version());
        assert_eq!(
            saved.state_sha256,
            super::sha256_bytes(&serde_json::to_vec(&saved.scene)?)
        );
        assert_eq!(saved.encode()?, bytes);
    }
    Ok(())
}
