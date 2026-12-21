use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use cap_fs_ext::{DirExt, FollowSymlinks, MetadataExt, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};

use super::{Manifest, digest};

pub(super) const MANIFEST_LIMIT: u64 = 1 << 20;

/// Check host-supplied paths as well as the fixed store layout. The private
/// registry and its ancestors must not be writable by untrusted packages.
pub(super) fn exists(path: &Path) -> Result<bool> {
    #[cfg(windows)]
    if let Some(std::path::Component::Prefix(prefix)) = path.components().next() {
        use std::path::Prefix;
        ensure!(
            matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)),
            "E_KIT_PATH: not a local drive"
        );
    }
    for entry in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        let metadata = match entry.symlink_metadata() {
            Ok(m) => m,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e.into()),
        };
        #[cfg(windows)]
        ensure!(
            std::os::windows::fs::MetadataExt::file_attributes(&metadata) & 0x400 == 0,
            "E_KIT_LINK: {}",
            entry.display()
        );
        ensure!(
            !metadata.is_symlink() && (metadata.is_dir() || (entry == path && metadata.is_file())),
            "E_KIT_LINK: {}",
            entry.display()
        );
    }
    Ok(true)
}

fn root(path: &Path) -> Result<Dir> {
    ensure!(
        exists(path)? && path.is_dir(),
        "E_KIT_DIRECTORY: {}",
        path.display()
    );
    Ok(Dir::open_ambient_dir(path, cap_std::ambient_authority())?)
}

fn plain(dir: &Dir, name: &std::ffi::OsStr, directory: bool) -> Result<()> {
    let meta = dir.symlink_metadata(name)?;
    #[cfg(windows)]
    ensure!(
        cap_fs_ext::OsMetadataExt::file_attributes(&meta) & 0x400 == 0,
        "E_KIT_LINK: reparse point"
    );
    ensure!(
        if directory {
            meta.is_dir()
        } else {
            meta.is_file()
        },
        "E_KIT_LINK: unexpected entry type"
    );
    Ok(())
}

fn read(dir: &Dir, relative: &Path, max: u64) -> Result<Vec<u8>> {
    let mut parent = dir.try_clone()?;
    for part in relative.parent().context("E_KIT_PATH")? {
        plain(&parent, part, true)?;
        parent = parent.open_dir_nofollow(part)?;
    }
    let name = relative.file_name().context("E_KIT_PATH")?;
    plain(&parent, name, false)?;
    let file = parent.open_with(
        name,
        OpenOptions::new().read(true).follow(FollowSymlinks::No),
    )?;
    let meta = file.metadata()?;
    ensure!(
        meta.is_file() && meta.nlink() == 1,
        "E_KIT_LINK: expected unlinked regular file"
    );
    ensure!(meta.len() <= max, "E_KIT_SIZE");
    let mut bytes = Vec::new();
    file.take(max + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= max, "E_KIT_SIZE");
    Ok(bytes)
}

pub(super) fn document(path: &Path) -> Result<Vec<u8>> {
    bounded(path, MANIFEST_LIMIT)
}

pub(super) fn bounded(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let dir = root(path.parent().context("E_KIT_PATH")?)?;
    read(
        &dir,
        Path::new(path.file_name().context("E_KIT_PATH")?),
        limit,
    )
}

pub(super) fn lock(store: &Path) -> Result<File> {
    if !exists(store)? {
        fs::create_dir_all(store)?;
    }
    let dir = root(store)?;
    let lock = dir.open_with(
        "write.lock",
        OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .follow(FollowSymlinks::No),
    )?;
    let meta = lock.metadata()?;
    ensure!(
        meta.is_file() && meta.nlink() == 1,
        "E_KIT_LINK: invalid lock"
    );
    let lock = lock.into_std();
    lock.lock()?;
    Ok(lock)
}

pub(super) fn write(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = File::create_new(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

/// Only copy captured, verified bytes. Never copy source permissions or links.
pub(super) fn verify(kit: &Manifest, source: &Path, stage: Option<&Path>) -> Result<()> {
    capture(kit, source, 256 << 20, |path, _, bytes| {
        if let Some(stage) = stage {
            let dest = stage.join(path);
            fs::create_dir_all(dest.parent().context("E_KIT_PATH")?)?;
            write(&dest, bytes)?;
        }
        Ok(())
    })
}

pub(super) fn capture(
    kit: &Manifest,
    source: &Path,
    mut left: u64,
    mut accept: impl FnMut(&Path, &str, &[u8]) -> Result<()>,
) -> Result<()> {
    let dir = root(source)?;
    for (name, hash) in kit.providers.iter().flat_map(|p| &p.files) {
        let path = Path::new(name);
        let bytes =
            read(&dir, path, left.min(64 << 20)).with_context(|| format!("E_KIT_FILE: {name}"))?;
        ensure!(digest(&bytes) == *hash, "E_KIT_PIN: {name}");
        left -= bytes.len() as u64;
        accept(path, hash, &bytes)?;
    }
    Ok(())
}

/// Installation must never add undeclared files (e.g. package manager hooks)
/// or directories. Walk only paths derived from the bounded manifest.
pub(super) fn exact_tree(kit: &Manifest, object: &Path) -> Result<()> {
    let mut expected = BTreeSet::from([object.join("manifest.json")]);
    for name in kit.providers.iter().flat_map(|p| p.files.keys()) {
        let file = object.join("files").join(name);
        expected.extend(
            file.ancestors()
                .take_while(|p| *p != object)
                .map(Path::to_owned),
        );
    }
    let mut dirs = vec![object.to_owned()];
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(&dir)? {
            let path = entry?.path();
            ensure!(
                expected.remove(&path) && exists(&path)?,
                "E_KIT_TREE: unexpected {}",
                path.display()
            );
            if path.is_dir() {
                dirs.push(path);
            }
        }
    }
    ensure!(expected.is_empty(), "E_KIT_TREE: incomplete installation");
    Ok(())
}

pub(super) fn publish(
    store: &Path,
    source: &Path,
    kit: &Manifest,
    manifest: &[u8],
    object: &Path,
) -> Result<()> {
    if exists(object)? {
        // The caller re-verifies the existing snapshot before activation too.
        return verify(kit, source, None);
    }
    let objects = store.join("objects");
    fs::create_dir_all(&objects)?;
    let stage = tempfile::tempdir_in(&objects)?;
    write(&stage.path().join("manifest.json"), manifest)?;
    verify(kit, source, Some(&stage.path().join("files")))?;
    fs::rename(stage.path(), object)?;
    let _ = stage.keep();
    Ok(())
}

pub(super) fn object(store: &Path, hash: &str) -> PathBuf {
    store.join("objects").join(hash)
}
