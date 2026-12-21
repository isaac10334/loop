//! Local user consent for a single exact HK1 execution scope per workspace.
//! Same-user code is trusted, never confined. A record is not a download,
//! source-sharing, privileged effect, or guest grant. No remote/CI fallback.
use crate::kit_commands::KitRequest;
use anyhow::{Context, Result, ensure};
use clap::Subcommand;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env, fs,
    io::Write,
    path::{Path, PathBuf},
};

#[derive(Subcommand)]
pub enum Action {
    /// Print the last local execution scope and input hashes, not source text.
    Inspect {
        #[arg(long, default_value = ".")]
        root: PathBuf,
    },
    /// Remove future consent; does not stop a running trusted process.
    Forget {
        #[arg(long, default_value = ".")]
        root: PathBuf,
    },
}
fn hash(data: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(data))
}
pub(crate) fn file_hash(path: &Path) -> Result<String> {
    let mut file = fs::File::open(path)?;
    let mut digest = Sha256::new();
    std::io::copy(&mut file, &mut digest)?;
    Ok(format!("{:x}", digest.finalize()))
}
pub(crate) fn regular(path: &Path) -> Result<()> {
    let m = fs::symlink_metadata(path)?;
    ensure!(
        m.is_file() && path.canonicalize()? == path,
        "linked or aliased input: {}",
        path.display()
    );
    Ok(())
}
pub(crate) fn user_dir(namespace: &str) -> Result<PathBuf> {
    let key = if cfg!(windows) {
        "LOCALAPPDATA"
    } else {
        "HOME"
    };
    let base = PathBuf::from(env::var_os(key).context("local user directory required")?);
    ensure!(base.is_absolute(), "expected absolute user directory");
    let base = base.canonicalize()?;
    let mut dir = base;
    for segment in [".loop-user", namespace] {
        dir.push(segment);
        if dir.try_exists()? {
            ensure!(dir.canonicalize()? == dir, "linked consent directory");
        }
    }
    Ok(dir)
}
fn location(root: &Path) -> Result<PathBuf> {
    let dir = user_dir("consent-v1")?;
    ensure!(
        !dir.starts_with(root),
        "consent storage must be outside workspace"
    );
    Ok(dir.join(format!("{}.json", hash(serde_json::to_vec(root)?))))
}
pub fn manage(action: Action) -> Result<()> {
    let root = match &action {
        Action::Inspect { root } | Action::Forget { root } => root.canonicalize()?,
    };
    let path = location(&root)?;
    if !path.try_exists()? {
        println!("{}", json!({"schemaVersion":1,"remembered":false}));
        return Ok(());
    }
    regular(&path)?;
    match action {
        Action::Inspect { .. } => {
            let record: Approval = serde_json::from_slice(&fs::read(path)?)?;
            println!("{}", serde_json::to_string_pretty(&record)?);
        }
        Action::Forget { .. } => {
            fs::remove_file(path)?;
            println!("{}", json!({"schemaVersion":1,"remembered":false}));
        }
    }
    Ok(())
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Approval {
    scope: Value,
    bun: PathBuf,
    bun_sha256: String,
    pub files: BTreeMap<String, String>,
    plan_id: String,
}
impl Approval {
    pub fn begin(r: &KitRequest, root: &Path) -> Result<Option<Self>> {
        if !r.use_remembered && !r.remember_here {
            return Ok(None);
        }
        ensure!(
            env::var_os("CI").is_none(),
            "CI cannot save or replay local consent; use explicit one-shot trust"
        );
        ensure!(
            r.config.as_deref() == Some(Path::new("loop.config.ts")) && r.target.is_some(),
            "select loop.config.ts and an explicit target"
        );
        ensure!(
            r.operation != "dev",
            "live dev may load new code; use one-shot consent or a pinned run"
        );
        let path = location(root)?;
        let host = env::var("COMPUTERNAME")
            .or_else(|_| fs::read_to_string("/etc/machine-id"))
            .context("machine identity unavailable")?;
        ensure!(!host.trim().is_empty(), "machine identity unavailable");
        let scope = json!({"schemaVersion":1,"root":root,"operation":r.operation,"target":r.target,"profile":r.profile,"port":r.port,"release":r.release,"instance":r.instance,"provider":"local:host-kit@1","grant":"execute:same-user","machine":hash(host),"cli":file_hash(&env::current_exe()?)?,"worker":hash(include_bytes!("../host-tools/dist/worker.js")),"policy":"local-only-v1"});
        let bun =
            PathBuf::from(env::var_os("LOOP_BUN").context(
                "set LOOP_BUN to the absolute trusted Bun binary for persistent consent",
            )?);
        ensure!(bun.is_absolute(), "LOOP_BUN must be absolute");
        let bun = bun.canonicalize()?;
        ensure!(
            !bun.starts_with(root),
            "choose a Bun executable outside the workspace"
        );
        for name in ["bunfig.toml", "tsconfig.json", "jsconfig.json"] {
            ensure!(
                !root.join(name).try_exists()?,
                "cannot pin {name} resolution; use one-shot consent"
            );
        }
        if r.remember_here {
            let bun_sha256 = file_hash(&bun)?;
            return Ok(Some(Self {
                scope,
                bun,
                bun_sha256,
                files: BTreeMap::new(),
                plan_id: String::new(),
            }));
        }
        regular(&path).context("no remembered execution in this workspace")?;
        let record: Self = serde_json::from_slice(&fs::read(&path)?)?;
        for (key, value) in scope.as_object().unwrap() {
            ensure!(&record.scope[key] == value, "{key} changed; review again");
        }
        ensure!(scope == record.scope, "execution scope changed");
        record.check_bun(&bun)?;
        record.verify_files(root)?;
        Ok(Some(record))
    }
    pub fn check_bun(&self, path: &Path) -> Result<()> {
        ensure!(
            self.bun == path && file_hash(path)? == self.bun_sha256,
            "Bun executable or pin changed"
        );
        Ok(())
    }
    fn verify_files(&self, root: &Path) -> Result<()> {
        ensure!(
            self.files.contains_key("loop.config.ts") && self.files.contains_key("package.json"),
            "missing executable closure"
        );
        for (name, digest) in &self.files {
            ensure!(
                Path::new(name)
                    .components()
                    .all(|c| matches!(c, std::path::Component::Normal(_))),
                "invalid closure path"
            );
            let path = root.join(name);
            regular(&path).with_context(|| format!("input disappeared or linked: {name}"))?;
            ensure!(file_hash(&path)? == *digest, "input changed: {name}");
        }
        Ok(())
    }
    pub fn finish(&mut self, root: &Path, plan: &Value, save: bool) -> Result<()> {
        let id = plan["planId"].as_str().context("missing plan id")?;
        if !save {
            ensure!(
                id == self.plan_id,
                "resolved target, inputs or policy changed"
            );
            let stored: Self =
                serde_json::from_slice(&fs::read(location(root)?).context("approval revoked")?)?;
            ensure!(
                stored.scope == self.scope && stored.plan_id == self.plan_id,
                "approval replaced"
            );
            return self.verify_files(root);
        }
        self.plan_id = id.to_owned();
        for item in plan["provenance"]["closure"]
            .as_array()
            .context("missing import closure")?
        {
            let path = PathBuf::from(item["path"].as_str().context("missing input path")?)
                .canonicalize()?;
            let name = path
                .strip_prefix(root)?
                .to_str()
                .context("non UTF-8 path")?
                .replace('\\', "/");
            self.files.insert(
                name,
                item["sha256"].as_str().context("missing digest")?.into(),
            );
        }
        self.verify_files(root)?;
        let path = location(root)?;
        let dir = path.parent().unwrap();
        fs::create_dir_all(dir)?;
        ensure!(location(root)? == path, "storage changed");
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        tmp.write_all(&serde_json::to_vec(self)?)?;
        tmp.as_file().sync_all()?;
        tmp.persist(path)?;
        Ok(())
    }
}
