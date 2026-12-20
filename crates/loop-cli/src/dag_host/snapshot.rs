//! Declared source trees are snapshots, not claims of hermetic execution.
use super::{BTreeMap, Context, Path, Result, ensure, file_sha256, fs};

pub(crate) fn hash_task_inputs(root: &Path, inputs: &[String]) -> Result<BTreeMap<String, String>> {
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
