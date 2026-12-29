//! Declared source trees are snapshots, not claims of hermetic execution.
use super::{BTreeMap, Context, Path, Result, ensure, file_sha256, fs};
use cap_fs_ext::{FollowSymlinks, MetadataExt, OpenOptionsFollowExt, OpenOptionsSyncExt};
use cap_std::fs::{Dir, OpenOptions};
use std::io::{ErrorKind, Read};

/// Read an optional flat root manifest without following links. Only an
/// absent entry counts as missing. The caller chooses a cap up to 1 MiB.
pub fn read_root_manifest(root: &Path, name: &str, limit: usize) -> Result<Option<Vec<u8>>> {
    ensure!(
        loop_core::workspace::is_profile_filename(name)
            && limit <= loop_core::workspace_preview::MAX_DOCUMENT,
        "E_TASK_INPUT: expected a bounded root filename"
    );
    let dir = Dir::open_ambient_dir(root, cap_std::ambient_authority())?;
    let metadata = match dir.symlink_metadata(name) {
        Ok(meta) => meta,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    #[cfg(windows)]
    ensure!(
        cap_fs_ext::OsMetadataExt::file_attributes(&metadata) & 0x400 == 0,
        "E_TASK_INPUT: {name} is a reparse point"
    );
    ensure!(
        metadata.is_file(),
        "E_TASK_INPUT: {name} must be a regular file"
    );
    read_present_manifest(&dir, name, limit).map(Some)
}

fn read_present_manifest(dir: &Dir, name: &str, limit: usize) -> Result<Vec<u8>> {
    // A FIFO substituted after the directory check must not block open on Unix.
    let file = dir
        .open_with(
            name,
            OpenOptions::new()
                .read(true)
                .follow(FollowSymlinks::No)
                .nonblock(true),
        )
        .with_context(|| format!("E_TASK_INPUT: cannot open {name}"))?;
    let metadata = file.metadata()?;
    ensure!(
        metadata.is_file() && metadata.nlink() == 1,
        "E_TASK_INPUT: {name} must be a regular file with a single link"
    );
    ensure!(
        metadata.len() <= limit as u64,
        "E_TASK_INPUT: {name} exceeds {limit} bytes"
    );
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= limit,
        "E_TASK_INPUT: {name} exceeds {limit} bytes"
    );
    Ok(bytes)
}

pub fn hash_task_inputs(root: &Path, inputs: &[String]) -> Result<BTreeMap<String, String>> {
    let mut snapshot = BTreeMap::new();
    for rel in inputs {
        let mut path = root.to_path_buf();
        for part in rel.split('/') {
            path.push(part);
            check_entry(&path)?;
        }
        visit(root, rel, &mut snapshot)?;
    }
    let mut names = std::collections::BTreeSet::new();
    for name in snapshot.keys() {
        ensure!(
            names.insert(name.to_lowercase()),
            "E_DAG_INPUT_ALIAS: {name}"
        );
    }
    Ok(snapshot)
}

pub(super) fn checked_output(root: &Path, rel: &str) -> Result<std::path::PathBuf> {
    let mut path = root.to_owned();
    for part in rel.split('/') {
        path.push(part);
        match fs::symlink_metadata(&path) {
            Ok(_) => {
                check_entry(&path)?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.into()),
        }
    }
    Ok(path)
}

fn check_entry(path: &Path) -> Result<fs::Metadata> {
    let meta = fs::symlink_metadata(path)
        .with_context(|| format!("E_DAG_MISSING_INPUT: {}", path.display()))?;
    #[cfg(windows)]
    let link = std::os::windows::fs::MetadataExt::file_attributes(&meta) & 0x400 != 0;
    #[cfg(not(windows))]
    let link = meta.is_symlink();
    ensure!(
        !link && (meta.is_dir() || meta.is_file()),
        "E_DAG_INPUT_TYPE: {}",
        path.display()
    );
    Ok(meta)
}

fn visit(root: &Path, rel: &str, snapshot: &mut BTreeMap<String, String>) -> Result<()> {
    let path = root.join(rel);
    let meta = check_entry(&path)?;
    if meta.is_file() {
        snapshot.insert(rel.into(), file_sha256(&path)?);
    } else {
        snapshot.insert(rel.into(), "directory".into());
        for child in fs::read_dir(path)? {
            let name = child?
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("E_DAG_INPUT_NAME: non-UTF8 under {rel}"))?;
            ensure!(!name.contains('\\'), "E_DAG_INPUT_NAME: {rel}/{name}");
            visit(root, &format!("{rel}/{name}"), snapshot)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn fifo_substituted_after_inspection_does_not_wait_for_a_writer() {
        let root = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(root.path(), cap_std::ambient_authority()).unwrap();
        let path = root.path().join("Cargo.lock");
        fs::write(&path, "ok").unwrap();
        assert!(dir.symlink_metadata("Cargo.lock").unwrap().is_file());
        fs::remove_file(&path).unwrap();
        assert!(
            std::process::Command::new("mkfifo")
                .arg(&path)
                .status()
                .unwrap()
                .success()
        );
        let (tx, rx) = std::sync::mpsc::channel();
        let reader = std::thread::spawn(move || {
            let _ = tx.send(read_present_manifest(&dir, "Cargo.lock", 4));
        });
        let result = rx.recv_timeout(std::time::Duration::from_secs(3));
        if result.is_err() {
            // Unstick a regressed blocking open so the test still joins the reader.
            let _ = fs::OpenOptions::new().read(true).write(true).open(path);
        }
        reader.join().unwrap();
        assert!(result.expect("blocked opening a FIFO").is_err());
    }

    #[test]
    fn root_documents_reject_oversize_and_link_aliases() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let read = || read_root_manifest(root, "Cargo.lock", 4);
        let path = root.join("Cargo.lock");
        assert_eq!(read().unwrap(), None);
        fs::write(&path, "abcd").unwrap();
        assert_eq!(read().unwrap().unwrap(), b"abcd");
        fs::write(&path, "abcde").unwrap();
        assert!(read().is_err());
        fs::write(&path, "x").unwrap();
        fs::hard_link(&path, root.join("alias")).unwrap();
        assert!(read().is_err());
        assert!(read_root_manifest(root, "../Cargo.lock", 4).is_err());
        #[cfg(unix)]
        {
            fs::remove_file(&path).unwrap();
            std::os::unix::fs::symlink(root.join("alias"), &path).unwrap();
            assert!(read().is_err());
        }
    }

    #[test]
    fn tracks_discovery_content_and_empty_directories_but_not_siblings() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let snapshot = || hash_task_inputs(root, &["src".to_owned()]);
        assert!(snapshot().is_err());
        fs::create_dir(root.join("src")).unwrap();
        let empty = snapshot().unwrap();
        fs::write(root.join("other"), "edit").unwrap();
        assert_eq!(snapshot().unwrap(), empty);
        let test = root.join("src/new.test.ts");
        fs::write(&test, "").unwrap();
        let added = snapshot().unwrap();
        assert_ne!(empty, added);
        fs::write(&test, "fail()").unwrap();
        assert_ne!(added, snapshot().unwrap());
        fs::remove_file(test).unwrap();
        assert_eq!(snapshot().unwrap(), empty);
    }
}
