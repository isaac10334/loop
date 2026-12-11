//! No-window workload replay with explicit, bounded input and checkpoint paths.
use anyhow::{Context, Result, ensure};
use clap::Parser;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use windows_wgpu_workload::{
    BRUSH_BYTES, PinnedBrush, Scene, TRACE_BYTES, TRACE_CAPACITY, sha256, trace,
};

const CHECKPOINT_BYTES: usize = 1024;
const VERSION: u32 = 1;

#[derive(Parser)]
#[command(about = "Replay the viewport workload without a window or GPU")]
struct Args {
    /// Local scope label to match on restore; not an identity credential.
    #[arg(long)]
    scope: String,
    #[arg(long)]
    brush: PathBuf,
    /// Expected lowercase SHA-256 of the exact brush bytes.
    #[arg(long)]
    brush_sha256: String,
    #[arg(long)]
    trace: PathBuf,
    #[arg(long)]
    restore: Option<PathBuf>,
    /// An absent output path. Existing checkpoints are never overwritten.
    #[arg(long)]
    save: Option<PathBuf>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Checkpoint {
    version: u32,
    scope: String,
    brush_sha256: String,
    scene: Scene,
}

impl Checkpoint {
    fn restore(bytes: &[u8], scope: &str, brush_sha256: &str) -> Result<Scene> {
        let checkpoint: Self = serde_json::from_slice(bytes)?;
        ensure!(
            checkpoint.version == VERSION,
            "unsupported checkpoint version"
        );
        ensure!(checkpoint.scope == scope, "checkpoint scope mismatch");
        ensure!(
            checkpoint.brush_sha256 == brush_sha256,
            "checkpoint brush mismatch"
        );
        checkpoint.scene.validate()
    }
}

fn main() -> Result<()> {
    let args = Args::parse();
    ensure!(
        valid_scope(&args.scope),
        "scope must be 1..=32 ASCII letters, digits, or hyphens"
    );
    let brush = PinnedBrush::read(&read(&args.brush, BRUSH_BYTES)?, &args.brush_sha256)?;
    let (mut scene, restored) = if let Some(path) = &args.restore {
        let bytes = read(path, CHECKPOINT_BYTES)?;
        (
            Checkpoint::restore(&bytes, &args.scope, &brush.sha256)?,
            Some(sha256(&bytes)),
        )
    } else {
        (Scene::default(), None)
    };
    let bytes = read(&args.trace, TRACE_BYTES)?;
    let commands = trace(&bytes)?;
    let count = commands.len();
    for command in commands {
        scene.apply(brush.brush, command)?;
    }
    let saved = if let Some(path) = &args.save {
        let record = serde_json::to_vec(&Checkpoint {
            version: VERSION,
            scope: args.scope.clone(),
            brush_sha256: brush.sha256.clone(),
            scene,
        })?;
        Some(commit(path, &record)?)
    } else {
        None
    };
    println!(
        "{}",
        serde_json::to_string(&json!({
            "version": VERSION, "scope": args.scope, "scene": scene,
            "traceSha256": sha256(&bytes), "brushSha256": brush.sha256,
            "restoredSha256": restored, "savedSha256": saved,
            "commandCount": count, "commandCapacity": TRACE_CAPACITY
        }))?
    );
    Ok(())
}

fn valid_scope(id: &str) -> bool {
    (1..=32).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn read(path: &Path, limit: usize) -> Result<Vec<u8>> {
    ensure!(
        fs::metadata(path)
            .with_context(|| format!("stat {}", path.display()))?
            .is_file(),
        "expected regular file: {}",
        path.display()
    );
    let mut bytes = Vec::new();
    File::open(path)?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= limit,
        "{} exceeds {limit} bytes",
        path.display()
    );
    Ok(bytes)
}

fn commit(path: &Path, data: &[u8]) -> Result<String> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(data)?;
    temp.as_file().sync_all()?;
    temp.persist_noclobber(path).with_context(|| {
        format!(
            "publish new checkpoint {}; existing paths are never replaced",
            path.display()
        )
    })?;
    Ok(sha256(data))
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_wgpu_workload::FIXTURE_BRUSH;

    #[test]
    fn checkpoint_is_scoped_and_no_clobber() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("a.json");
        let pin = sha256(FIXTURE_BRUSH);
        let bytes = serde_json::to_vec(&Checkpoint {
            scope: "a".into(),
            version: VERSION,
            brush_sha256: pin.clone(),
            scene: Scene::default(),
        })?;
        assert_eq!(commit(&file, &bytes)?, sha256(&bytes));
        assert!(commit(&file, b"cannot clobber").is_err());
        let restored = read(&file, CHECKPOINT_BYTES)?;
        assert_eq!(restored, bytes);
        assert_eq!(Checkpoint::restore(&restored, "a", &pin)?, Scene::default());
        assert!(Checkpoint::restore(&restored, "b", &pin).is_err());
        assert!(Checkpoint::restore(&restored, "a", "wrong").is_err());
        Ok(())
    }
}
