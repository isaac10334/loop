//! Local, single-result reuse for one direct rustc metadata action.
//! The trusted host owns the approved installation, private temporary storage
//! and destination. Never import a receipt or run an arbitrary command here.

use super::{current_platform, hash_task_inputs, verify_dag_outputs};
use crate::task_dag::TaskPlannerComponent;
use crate::toolchain_host::{check_tool_platform, file_sha256, supervised};
use anyhow::{Context, Result, ensure};
use loop_core::task_dag::{
    DagReceipt, TaskPlan, TaskReceipt, WorkspaceContext, compute_task_cache_key,
    create_dag_receipt, plan_dag,
};
use loop_core::toolchain::{ApprovalPolicy, ExecutionGrant, ExecutionMode, ToolPin, bytes_digest};
use loop_core::workspace::{SourceSnapshot, verify_source_snapshot};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use tempfile::NamedTempFile;

const OUTPUT: &str = "result.rmeta";
const VIRTUAL_ROOT: &str = "/loop";
const ARGS: &[&str] = &[
    "--crate-name",
    "local_action",
    "--crate-type",
    "lib",
    "--edition",
    "2021",
    "--emit",
    "metadata=result.rmeta,dep-info=inputs.d",
    "src/lib.rs",
];

/// An operator-selected stable rustup installation (never a proxy) and
/// live authority. Keep the installation and OS trusted and quiescent.
pub struct RustMetadata<'a> {
    pub sysroot: &'a Path,
    pub target: &'a str,
    pub pin: &'a ToolPin,
    pub approvals: &'a ApprovalPolicy,
    pub grant: &'a ExecutionGrant,
    pub planner: &'a TaskPlannerComponent,
}

/// Only this process can retain a successful producer record. Dropping it
/// removes the private output. The public DAG receipt alone cannot restore it.
pub struct LocalResult {
    task: TaskReceipt,
    reads: BTreeSet<String>,
    blob: NamedTempFile,
}

impl LocalResult {
    /// Files actually named by rustc, a subset of the keyed snapshot.
    pub fn reads(&self) -> &BTreeSet<String> {
        &self.reads
    }
}

fn check_sources(source: &SourceSnapshot) -> Result<()> {
    verify_source_snapshot(source)?;
    ensure!(
        source.dependencies.is_empty() && source.files.contains_key("src/lib.rs"),
        "E_RUST_ROOT"
    );
    for (path, text) in &source.files {
        // Reject whole classes of syntax, even in comments. No attributes
        // (including path overrides), explicit externs or file inclusion.
        // Ordinary mod resolution stays inside the newly materialized tree.
        ensure!(
            path.starts_with("src/")
                && path.ends_with(".rs")
                && path
                    .split('/')
                    .all(loop_core::workspace::is_profile_filename)
                && text.is_ascii()
                && !text.contains(['#', '\0'])
                && !text.contains("include")
                && !text.contains("extern"),
            "E_RUST_SOURCE: {path}"
        );
    }
    Ok(())
}

fn checked_reads(dep_info: &str, source: &SourceSnapshot, value: &str) -> Result<BTreeSet<String>> {
    let mut lines = dep_info.lines();
    let inputs = lines
        .next()
        .and_then(|line| line.strip_prefix("inputs.d: "))
        .context("E_RUST_DEP_INFO")?;
    let mut reads = BTreeSet::new();
    for input in inputs.split_ascii_whitespace() {
        let path = input.replace('\\', "/");
        ensure!(
            source.files.contains_key(&path),
            "E_RUST_UNDECLARED: {path}"
        );
        ensure!(reads.insert(path), "E_RUST_DEP_INFO: duplicate input");
    }
    ensure!(reads.contains("src/lib.rs"), "E_RUST_DEP_INFO");
    let mut lines = lines.filter(|line| !line.is_empty());
    let output_rule = format!("{OUTPUT}: {inputs}");
    ensure!(
        lines.next() == Some(output_rule.as_str()),
        "E_RUST_DEP_INFO"
    );
    let mut outstanding = reads.clone();
    for line in lines {
        if let Some(name) = line.strip_suffix(':') {
            ensure!(
                outstanding.remove(&name.replace('\\', "/")),
                "E_RUST_DEP_INFO"
            );
        } else {
            ensure!(
                line == format!("# env-dep:LOOP_VALUE={value}"),
                "E_RUST_DEP_INFO: unexpected dependency"
            );
        }
    }
    ensure!(
        outstanding.is_empty(),
        "E_RUST_DEP_INFO: incomplete dependency list"
    );
    Ok(reads)
}

fn check_plan(plan: &TaskPlan) -> Result<()> {
    ensure!(plan.order.len() == 1, "E_RUST_PLAN");
    let node = &plan.tasks[&plan.order[0]];
    ensure!(
        node.tool_id == "rustc"
            && node.working_dir == "."
            && node.args.is_empty()
            && node.deps.is_empty()
            && node.inputs == ["src"]
            && node.outputs == [OUTPUT]
            && !node.network_allowed,
        "E_RUST_PLAN"
    );
    Ok(())
}

/// Bind the target libraries and compiler runtime, including membership.
/// The host supplies a stable, complete standard rustup distribution.
fn libraries(sysroot: &Path, target: &str) -> Result<BTreeMap<String, String>> {
    let mut paths = vec![format!("lib/rustlib/{}/lib", target)];
    for dir in ["bin", "lib"] {
        for entry in fs::read_dir(sysroot.join(dir))? {
            let name = entry?
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("E_RUST_LIBRARY"))?;
            let lower = name.to_ascii_lowercase();
            if lower.ends_with(".dll") || lower.ends_with(".dylib") || lower.contains(".so") {
                paths.push(format!("{dir}/{name}"));
            }
        }
    }
    hash_task_inputs(sysroot, &paths)
}

impl RustMetadata<'_> {
    fn compile(
        &self,
        compiler: &Path,
        source: &SourceSnapshot,
        value: &str,
        node: &loop_core::task_dag::TaskNode,
        key: String,
    ) -> Result<LocalResult> {
        let work = tempfile::tempdir()?;
        for (path, text) in &source.files {
            let file = work.path().join(path);
            fs::create_dir_all(file.parent().context("E_RUST_PATH")?)?;
            fs::File::create_new(file)?.write_all(text.as_bytes())?;
        }
        ensure!(
            file_sha256(compiler)? == self.pin.binary_sha256,
            "E_RUST_COMPILER"
        );
        // rustc embeds its working directory in metadata even with a relative root.
        let mut remap = work.path().as_os_str().to_owned();
        remap.push("=");
        remap.push(VIRTUAL_ROOT);
        let mut command = Command::new(compiler);
        command
            .current_dir(work.path())
            .env_clear()
            .env("LOOP_VALUE", value)
            .stdin(Stdio::null())
            .args(ARGS)
            .arg("--remap-path-prefix")
            .arg(remap)
            .arg("--target")
            .arg(self.target)
            .arg("--sysroot")
            .arg(self.sysroot);
        let result = supervised(&mut command, 30_000, || self.grant.is_revoked())?;
        ensure!(
            result.status.success(),
            "E_RUST_FAILED: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        let dep = crate::profile::read(&work.path().join("inputs.d"), 1024 * 1024)?;
        let reads = checked_reads(std::str::from_utf8(&dep)?, source, value)?;
        let bytes = crate::profile::read(&work.path().join(OUTPUT), 16 * 1024 * 1024)?;
        ensure!(!bytes.is_empty(), "E_RUST_EMPTY_OUTPUT");
        let mut blob = NamedTempFile::new()?;
        blob.write_all(&bytes)?;
        Ok(LocalResult {
            reads,
            blob,
            task: TaskReceipt {
                task_id: node.id.clone(),
                tool_id: node.tool_id.clone(),
                tool_pin_digest: self.pin.pin_digest()?,
                cache_key: key,
                cache_hit: false,
                exit_code: 0,
                cancelled: false,
                stdout_sha256: bytes_digest(&result.stdout),
                stderr_sha256: bytes_digest(&result.stderr),
                outputs: BTreeMap::from([(OUTPUT.into(), bytes_digest(&bytes))]),
            },
        })
    }

    /// Run the pinned planner on each request. The snapshot is the entire
    /// project. The only explicit environment value is LOOP_VALUE.
    /// Supply a vacant output in an existing private directory. Failed or
    /// revoked work never replaces the previous successful result.
    pub fn run(
        &self,
        source: &SourceSnapshot,
        value: &str,
        destination: &Path,
        previous: &mut Option<LocalResult>,
    ) -> Result<DagReceipt> {
        check_sources(source)?;
        ensure!(self.planner.is_deterministic(), "E_RUST_PLANNER");
        ensure!(
            self.sysroot.is_absolute()
                && !self.target.is_empty()
                && self
                    .target
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
                && value.len() <= 1024
                && value
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b)),
            "E_RUST_ARGUMENT"
        );
        ensure!(
            self.pin.tool_id == "rustc"
                && self.pin.provider_id == "installed"
                && self.pin.archive_sha256 == self.pin.binary_sha256
                && self.pin.source_uri.is_none()
                && self.grant.mode() == ExecutionMode::Offline,
            "E_RUST_POLICY"
        );
        check_tool_platform(&self.pin.platform)?;
        let approval = self.approvals.require_approved(self.pin)?;
        let pin = self.pin.pin_digest()?;
        self.grant.check_active_for_pin(&pin)?;
        let compiler = self
            .sysroot
            .join("bin")
            .join(format!("rustc{}", std::env::consts::EXE_SUFFIX));
        ensure!(
            file_sha256(&compiler)? == self.pin.binary_sha256,
            "E_RUST_COMPILER"
        );
        let ctx = WorkspaceContext {
            workspace_name: "rust-metadata".into(),
            root_digest: source.digest.clone(),
            platform: current_platform().into(),
            js_runtime: "none".into(),
        };
        let plan = plan_dag(self.planner.plan(&ctx)?)?;
        check_plan(&plan)?;
        let node = &plan.tasks[&plan.order[0]];
        let inputs = source
            .files
            .iter()
            .map(|(name, text)| (name.clone(), bytes_digest(text.as_bytes())))
            .collect();
        let action = compute_task_cache_key(node, &pin, &inputs, &BTreeMap::new())?;
        let key = bytes_digest(&serde_json::to_vec(&(
            "rust-metadata-v1",
            action,
            &ctx,
            &plan.graph_digest,
            self.planner.sha256(),
            ARGS,
            VIRTUAL_ROOT,
            self.sysroot,
            self.target,
            libraries(self.sysroot, self.target)?,
            value,
            approval,
            self.grant.grant_id(),
        ))?);
        let output = destination.join(OUTPUT);
        ensure!(!output.try_exists()?, "E_DAG_OUTPUT_OCCUPIED");
        let mut fresh = None;
        let producer = if let Some(prior) = previous.as_ref().filter(|p| p.task.cache_key == key) {
            prior
        } else {
            fresh.insert(self.compile(&compiler, source, value, node, key)?)
        };
        let bytes = crate::profile::read(producer.blob.path(), 16 * 1024 * 1024)?;
        ensure!(
            bytes_digest(&bytes) == producer.task.outputs[OUTPUT],
            "E_DAG_OUTPUT_TAMPERED"
        );
        let mut task = producer.task.clone();
        task.cache_hit = fresh.is_none();
        let receipt = create_dag_receipt(
            &plan,
            self.planner.sha256().into(),
            source.digest.clone(),
            ctx.js_runtime,
            vec![task],
        )?;
        let mut staged = NamedTempFile::new_in(destination)?;
        staged.write_all(&bytes)?;
        self.grant.check_active_for_pin(&pin)?;
        staged.persist_noclobber(output)?;
        verify_dag_outputs(&receipt, &plan, destination)?;
        if fresh.is_some() {
            *previous = fresh;
        }
        Ok(receipt)
    }
}

#[cfg(test)]
mod tests;
