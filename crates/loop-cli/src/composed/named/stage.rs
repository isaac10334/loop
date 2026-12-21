//! Trusted local Cargo, not a sandbox. The active application never supplies a
//! command. Approval covers the recipe, not mutable sources or the environment.
use super::*;
use crate::trust::file_hash;
use serde_json::Value;
use std::{
    process::{Command, Stdio},
    time::Instant,
};

#[derive(clap::Args)]
pub struct Build {
    name: String,
    /// Trusted directory with Cargo.toml, Cargo.lock and one root cdylib.
    project: PathBuf,
    /// Separate disposable copy of the desktop profile and all its artifacts.
    #[arg(long)]
    staged_profile: PathBuf,
    /// Actual toolchain Cargo executable, not a rustup shim.
    #[arg(long)]
    cargo: PathBuf,
    /// Matching toolchain rustc executable.
    #[arg(long)]
    rustc: PathBuf,
    /// Reuse a reviewed recipe once. Native build scripts inherit your environment.
    #[arg(long)]
    approve_build: Option<String>,
}
const ARGS: &[&str] = &[
    "build",
    "--frozen",
    "--offline",
    "--lib",
    "--release",
    "--target",
    "wasm32-wasip2",
    "--target-dir",
    "target",
    "--message-format=json",
];

fn artifact(data: &[u8], project: &Path) -> Result<PathBuf> {
    let mut output = None;
    for line in data.split(|b| *b == b'\n').filter(|line| !line.is_empty()) {
        let msg: Value = serde_json::from_slice(line)?;
        if msg["reason"] != "compiler-artifact" || msg["target"]["crate_types"] != json!(["cdylib"])
        {
            continue;
        }
        let manifest = Path::new(msg["manifest_path"].as_str().context("E_BUILD_MANIFEST")?);
        if manifest.canonicalize()? != project.join("Cargo.toml") {
            continue;
        }
        for file in msg["filenames"].as_array().context("E_BUILD_FILES")? {
            let path = Path::new(file.as_str().context("E_BUILD_FILE")?);
            if path.extension().is_some_and(|ext| ext == "wasm") {
                let path = path.canonicalize()?;
                ensure!(
                    path.parent() == Some(project.join("target/wasm32-wasip2/release").as_path())
                        && output.is_none(),
                    "E_BUILD_OUTPUT"
                );
                output = Some(path);
            }
        }
    }
    output.context("E_BUILD_OUTPUT: expected one root cdylib Component")
}

impl Build {
    fn scope(&self, receipt: &Receipt) -> Result<Value> {
        let manifest = self.project.join("Cargo.toml");
        let lock = self.project.join("Cargo.lock");
        for path in [
            &self.cargo,
            &self.rustc,
            &manifest,
            &lock,
            &self.staged_profile,
        ] {
            regular(path)?;
        }
        Ok(
            json!({"policy":"cargo-stage-v1","namedApproval":receipt.approval,
            "project":self.project,"manifestSha256":file_hash(&manifest)?,"lockSha256":file_hash(&lock)?,
            "cargo":self.cargo,"cargoSha256":file_hash(&self.cargo)?,"args":ARGS,
            "rustc":self.rustc,"rustcSha256":file_hash(&self.rustc)?,"stage":self.staged_profile,
            "trust":"Native Cargo, config, build scripts, dependencies, mutable sources and inherited environment. Offline dependency resolution only; not network isolation. Replaces staged root and profile. No launch authority."}),
        )
    }
    fn compile(&self) -> Result<Vec<u8>> {
        let mut child = Command::new(&self.cargo)
            .current_dir(&self.project)
            .args(ARGS)
            .env("RUSTC", &self.rustc)
            .env("CARGO_NET_OFFLINE", "true")
            .env("RUSTUP_AUTO_INSTALL", "0")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut messages = Vec::new();
        let read = child
            .stdout
            .take()
            .unwrap()
            .take((8 << 20) + 1)
            .read_to_end(&mut messages);
        let status = child.wait()?;
        read?;
        ensure!(
            status.success() && messages.len() <= 8 << 20,
            "E_BUILD_FAILED: check the reviewed Cargo build locally"
        );
        let path = artifact(&messages, &self.project)?;
        regular(&path)?;
        let mut bytes = Vec::new();
        fs::File::open(path)?
            .take((32 << 20) + 1)
            .read_to_end(&mut bytes)?;
        ensure!(
            bytes.len() <= 32 << 20 && bytes.starts_with(b"\0asm\x0d\0\x01\0"),
            "E_BUILD_COMPONENT"
        );
        Ok(bytes)
    }
    pub(super) fn run(mut self) -> Result<()> {
        let start = Instant::now();
        let (receipt, linked) = verified(&self.name)?;
        self.project = self.project.canonicalize()?;
        self.cargo = self.cargo.canonicalize()?;
        self.rustc = self.rustc.canonicalize()?;
        ensure!(
            self.staged_profile.symlink_metadata()?.is_file() && is_profile(&self.staged_profile),
            "E_BUILD_STAGE"
        );
        self.staged_profile = self.staged_profile.canonicalize()?;
        let dir = self.staged_profile.parent().context("E_BUILD_STAGE")?;
        ensure!(
            !receipt.request.headless && Some(dir) != receipt.request.profile.parent(),
            "E_BUILD_STAGE: use a separate desktop profile directory"
        );
        let staged = Linked::load(&self.staged_profile)?;
        let mut profile: loop_host::profile::Profile =
            serde_json::from_value(json!(staged.profile()))?;
        let root = profile
            .component
            .iter_mut()
            .find(|n| n.id == profile.root)
            .context("E_BUILD_ROOT")?;
        let original = linked
            .profile()
            .component
            .iter()
            .find(|n| n.id == profile.root)
            .context("E_BUILD_ROOT")?;
        root.sha256.clone_from(&original.sha256);
        ensure!(
            json!(profile) == json!(linked.profile()),
            "E_BUILD_SCOPE: only the root digest may differ"
        );
        let scope = self.scope(&receipt)?;
        let approval = format!("{:x}", Sha256::digest(serde_json::to_vec(&scope)?));
        let Some(token) = &self.approve_build else {
            println!(
                "{}",
                json!({"scope":scope,"approval":approval,"executed":false})
            );
            return Ok(());
        };
        ensure!(*token == approval, "E_BUILD_APPROVAL: review the recipe");
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(dir.join(".loop-stage.lock"))?;
        lock.try_lock().context("E_BUILD_BUSY")?;
        let bytes = self.compile()?;
        let hash = format!("{:x}", Sha256::digest(&bytes));
        let root = profile
            .component
            .iter_mut()
            .find(|n| n.id == profile.root)
            .unwrap();
        root.sha256.clone_from(&hash);
        let file = root.file.clone();
        let temp = tempfile::tempdir_in(dir)?;
        let candidate = temp.path().join(self.staged_profile.file_name().unwrap());
        let wasm = temp.path().join(&file);
        for name in profile
            .component
            .iter()
            .map(|n| &n.file)
            .chain(profile.program.iter().map(|p| &p.file))
        {
            if name != &file {
                fs::copy(dir.join(name), temp.path().join(name))?;
            }
        }
        fs::write(&wasm, bytes)?;
        fs::write(&candidate, toml::to_string(&profile)?)?;
        let checked = Linked::load(&candidate)?;
        Instance::check_grants(
            &checked,
            checked.sha256(),
            &grants(
                receipt.request.gpu_for.clone(),
                receipt.request.lookup.clone(),
            )?,
        )?;
        ensure!(
            self.scope(&verified(&self.name)?.0)? == scope
                && Linked::load(&self.staged_profile)?.sha256() == staged.sha256(),
            "E_BUILD_STALE"
        );
        let changed = checked.component_sha256() != staged.component_sha256();
        if changed {
            fs::rename(&wasm, dir.join(file))?;
            fs::rename(&candidate, &self.staged_profile)
                .context("E_BUILD_COMMIT: restore the staging copy before retrying")?;
        }
        println!(
            "{}",
            json!({"executed":true,"changed":changed,"rootSha256":hash,"componentSha256":checked.component_sha256(),"profileSha256":if changed {checked.sha256()} else {staged.sha256()},"elapsedUs":start.elapsed().as_micros()})
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn require_one_reported_root_artifact_inside_target() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let project = temp.path().canonicalize()?;
        let manifest = project.join("Cargo.toml");
        let dir = project.join("target/wasm32-wasip2/release");
        fs::create_dir_all(&dir)?;
        let wasm = dir.join("root.wasm");
        let other = project.join("other.wasm");
        for path in [&manifest, &wasm, &other] {
            fs::write(path, [])?;
        }
        let report = |files: &[&Path]| {
            json!({"reason":"compiler-artifact","manifest_path":manifest,
            "target":{"crate_types":["cdylib"]},"filenames":files})
            .to_string()
        };
        assert_eq!(artifact(report(&[&wasm]).as_bytes(), &project)?, wasm);
        for invalid in [
            report(&[]),
            report(&[&wasm, &wasm]),
            report(&[&other]),
            "{}".into(),
        ] {
            assert!(artifact(invalid.as_bytes(), &project).is_err());
        }
        Ok(())
    }
}
