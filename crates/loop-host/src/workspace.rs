//! Operator-selected, offline development host. One planner, one workspace,
//! one writer. The client cannot name a path, issue command lines or add grants.
//! Executables and everything they build/run are trusted native code, not sandboxed.
//! Use a separate OS account/container for untrusted projects. No application grants.
use crate::{
    assembly,
    dag_host::{self, current_platform, snapshot_plan},
    resident::{Handler, Job},
    task_dag::TaskPlannerComponent,
    toolchain_host::{HostExecutionContext, file_sha256},
};
use anyhow::{Context, Result, ensure};
use loop_core::{
    json::decode_strict_json,
    task_dag::{TaskPlan, WorkspaceContext, plan_dag},
    toolchain::{
        ApprovalPolicy, ExecutionGrant, ExecutionMode, ResolvedToolArtifact,
        TOOLCHAIN_MANIFEST_FORMAT, ToolPin, ToolchainError, ToolchainManifest, ToolchainProvider,
        ToolchainRegistry, bytes_digest,
    },
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

/// An operator file, never searched for under the workspace. Only the owner of
/// this file can authorize a graph. A null graph pin permits planning alone.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Policy {
    schema: u32,
    root: PathBuf,
    store: PathBuf,
    manifest_sha256: String,
    generation: u64,
    profile: String,
    graph_digest: Option<String>,
    allow_watch: bool,
    tools: BTreeMap<String, Executable>,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Executable {
    path: PathBuf,
    version: String,
    sha256: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    profile: String,
    #[serde(default)]
    watch: bool,
}

struct Installed(BTreeMap<String, Executable>);
impl ToolchainProvider for Installed {
    fn provider_id(&self) -> &str {
        "installed"
    }
    fn resolve_cached(
        &self,
        pin: &ToolPin,
    ) -> Result<Option<ResolvedToolArtifact>, ToolchainError> {
        let Some(tool) = self.0.get(&pin.tool_id) else {
            return Ok(None);
        };
        let sha = file_sha256(&tool.path)?;
        Ok(Some(ResolvedToolArtifact {
            location: tool.path.to_string_lossy().into_owned(),
            archive_sha256: sha.clone(),
            binary_sha256: sha,
            cache_hit: true,
        }))
    }
    fn acquire(
        &self,
        _: &ToolPin,
        _: ExecutionMode,
    ) -> Result<ResolvedToolArtifact, ToolchainError> {
        Err(ToolchainError::OfflineMissing(
            "install and pin the tool outside this host".into(),
        ))
    }
}

type Inputs = BTreeMap<String, BTreeMap<String, String>>;
struct Review {
    graph: TaskPlan,
    root_digest: String,
    inputs: Inputs,
    approval: String,
    watch: bool,
}

/// Share this handler between embedded `Session` and loopback `Server`.
/// A resident caches compiled code only. Each plan gets a fresh guest and is
/// bound to the exact installation generation, host policy and source snapshot.
pub struct Workspace {
    policy: Policy,
    file: PathBuf,
    policy_pin: String,
    planner: TaskPlannerComponent,
    manifest: ToolchainManifest,
}
impl Workspace {
    pub fn open(operator_file: &Path) -> Result<Self> {
        let file = operator_file
            .canonicalize()
            .context("E_WORKSPACE_POLICY: supply a trusted operator file")?;
        ensure!(
            file.metadata()?.len() <= 128 * 1024,
            "E_WORKSPACE_POLICY_SIZE"
        );
        let bytes = fs::read(&file)?;
        let mut policy: Policy = serde_json::from_value(decode_strict_json(&bytes)?)?;
        ensure!(
            policy.schema == 1 && policy.root.is_absolute() && policy.store.is_absolute(),
            "E_WORKSPACE_POLICY: schema 1, absolute paths required"
        );
        policy.root = policy.root.canonicalize()?;
        policy.store = policy.store.canonicalize()?;
        ensure!(
            policy.root.is_dir()
                && !file.starts_with(&policy.root)
                && !policy.store.starts_with(&policy.root)
                && !policy.root.starts_with(&policy.store),
            "E_WORKSPACE_TRUST_ROOT: separate policy, store and source"
        );
        let active = Self::selection(&policy)?;
        ensure!(
            active.manifest.contract == "loopkit:workspace-dag/task-dag@0.1.0"
                && active.manifest.target == "wasm32-wasip2",
            "E_WORKSPACE_CONTRACT"
        );
        let mut planners = active
            .manifest
            .providers
            .iter()
            .filter(|p| p.kind == assembly::Kind::DevelopmentPlanner)
            .flat_map(|p| p.files.iter())
            .filter(|(path, _)| path.ends_with(".wasm"));
        let (path, pin) = planners
            .next()
            .context("E_WORKSPACE_PLANNER: missing development planner")?;
        ensure!(
            planners.next().is_none(),
            "E_WORKSPACE_PLANNER: ambiguous planners"
        );
        let planner = TaskPlannerComponent::compile_verified(
            &fs::read(active.directory.join(path))?,
            &format!("sha256:{pin}"),
        )?;
        let mut tools = BTreeMap::new();
        for (id, t) in &mut policy.tools {
            ensure!(
                t.path.is_absolute() && t.path.is_file(),
                "E_WORKSPACE_TOOL_MISSING: {id}; install separately and pin the executable"
            );
            t.path = t.path.canonicalize()?;
            ensure!(
                !t.path.starts_with(&policy.root)
                    && t.path.to_str().is_some()
                    && file_sha256(&t.path)? == t.sha256,
                "E_WORKSPACE_TOOL_PIN: {id}; review binary and version"
            );
            // Local installation is an unwrapped file, not a downloaded archive.
            tools.insert(
                id.clone(),
                ToolPin {
                    tool_id: id.clone(),
                    version: t.version.clone(),
                    platform: current_platform().into(),
                    provider_id: "installed".into(),
                    archive_sha256: t.sha256.clone(),
                    binary_sha256: t.sha256.clone(),
                    source_uri: None,
                },
            );
        }
        let manifest = ToolchainManifest {
            format: TOOLCHAIN_MANIFEST_FORMAT.into(),
            tools,
        };
        manifest.validate()?;
        Ok(Self {
            policy,
            file,
            policy_pin: bytes_digest(&bytes),
            planner,
            manifest,
        })
    }
    fn selection(p: &Policy) -> Result<assembly::Resolved> {
        let active = assembly::resolve(&p.store)?;
        ensure!(
            active.manifest_sha256 == p.manifest_sha256 && active.generation == p.generation,
            "E_WORKSPACE_GENERATION: review the selected planner and reopen"
        );
        Ok(active)
    }
    fn current(&self) -> Result<()> {
        ensure!(
            file_sha256(&self.file)? == self.policy_pin,
            "E_WORKSPACE_POLICY_CHANGED"
        );
        Self::selection(&self.policy)?;
        Ok(())
    }
    fn review(&self, input: &Input) -> Result<Review> {
        let p = &self.policy;
        ensure!(
            input.profile == p.profile && (!input.watch || p.allow_watch),
            "E_WORKSPACE_PROFILE"
        );
        self.current()?;
        let root_digest = dag_host::compute_workspace_root_digest(&p.root)?;
        let graph = plan_dag(self.planner.plan(&WorkspaceContext {
            workspace_name: "workspace".into(),
            root_digest: root_digest.clone(),
            platform: current_platform().into(),
            js_runtime: input.profile.clone(),
        })?)?;
        for node in graph.tasks.values() {
            ensure!(
                !node.network_allowed && node.working_dir == ".",
                "E_WORKSPACE_SCOPE: offline root tasks only"
            );
            ensure!(
                self.manifest.tools.contains_key(&node.tool_id),
                "E_WORKSPACE_TOOL_MISSING: {}",
                node.tool_id
            );
        }
        let inputs = snapshot_plan(&p.root, &graph)?;
        let approval = bytes_digest(&serde_json::to_vec(&(
            "loop-development-v1",
            &self.policy_pin,
            self.planner.sha256(),
            &root_digest,
            &graph.graph_digest,
            &inputs,
            input.watch,
        ))?);
        Ok(Review {
            graph,
            root_digest,
            inputs,
            approval,
            watch: input.watch,
        })
    }
    fn authorized(&self, r: &Review) -> bool {
        self.policy.graph_digest.as_ref() == Some(&r.graph.graph_digest)
    }
    fn run(&self, input: Input, approval: String, job: &Job) -> Result<Value> {
        // File lock excludes other processes using the same operator policy.
        let lock = fs::File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.file.with_added_extension("writer"))?;
        lock.try_lock().context("E_WORKSPACE_BUSY")?;
        let p = &self.policy;
        let mut review = self.review(&input)?;
        ensure!(
            review.approval == approval,
            "E_WORKSPACE_STALE: replan source or policy"
        );
        ensure!(
            self.authorized(&review),
            "E_WORKSPACE_DENIED: operator must approve graph"
        );
        let mut registry = ToolchainRegistry::new();
        registry.register(Box::new(Installed(p.tools.clone())))?;
        let cancel = job.cancellation.clone();
        let executor =
            HostExecutionContext::with_cancellation(registry, move || cancel.is_cancelled());
        let mut allowed = ApprovalPolicy::default();
        for id in &review.graph.required_tools {
            allowed.approve_pin(&self.manifest.tools[id], "workspace-operator")?;
        }
        let grant = ExecutionGrant::scoped(
            &job.id,
            allowed.approved_pins.keys().cloned().collect(),
            ExecutionMode::Offline,
        );
        let mut runs = 0u64;
        loop {
            ensure!(!job.cancellation.is_cancelled(), "E_WORKSPACE_CANCELLED");
            self.current()?;
            ensure!(self.authorized(&review), "E_WORKSPACE_DENIED");
            let receipt = dag_host::execute_checked(
                &review.graph,
                self.planner.sha256(),
                &review.root_digest,
                &p.profile,
                &p.root,
                &self.manifest,
                &allowed,
                &grant,
                &executor,
                &job.cancellation,
                Some(&review.inputs),
            )?;
            ensure!(
                !receipt.tasks.iter().any(|task| task.cancelled),
                "E_WORKSPACE_CANCELLED"
            );
            dag_host::verify_dag_outputs(&receipt, &review.graph, &p.root)?;
            runs += 1;
            let state = json!({"runs":runs,"approval":review.approval,"receiptDigest":receipt.receipt_digest,"graphDigest":review.graph.graph_digest});
            job.publish(state.clone())?;
            if !review.watch {
                return Ok(json!({"state":state,"receipt":receipt}));
            }
            // Watch authorizes future content of the declared inputs only. Replan
            // on each change and fence graph, generation and operator privileges.
            loop {
                std::thread::sleep(Duration::from_millis(200));
                ensure!(!job.cancellation.is_cancelled(), "E_WORKSPACE_CANCELLED");
                self.current()?;
                if snapshot_plan(&p.root, &review.graph)? != review.inputs
                    || dag_host::compute_workspace_root_digest(&p.root)? != review.root_digest
                {
                    break;
                }
            }
            review = self.review(&input)?;
        }
    }
}
impl Handler for Workspace {
    fn plan(&self, input: Value) -> Result<Value> {
        let review = self.review(&serde_json::from_value(input)?)?;
        Ok(
            json!({"approval":review.approval,"authorized":self.authorized(&review),"graph":review.graph,"watch":review.watch,"workspaceDigest":review.root_digest,"inputDigest":bytes_digest(&serde_json::to_vec(&review.inputs)?),"plannerSha256":self.planner.sha256(),"policyDigest":self.policy_pin,"generation":self.policy.generation,"tools":self.manifest,"offline":true}),
        )
    }
    fn execute(&self, input: Value, approval: String, job: Job) -> Result<Value> {
        let result = self.run(serde_json::from_value(input)?, approval, &job);
        if let Err(error) = &result
            && !job.cancellation.is_cancelled()
        {
            let message = error.to_string();
            let code = message.split(':').next().unwrap_or("");
            let safe = match code {
                "E_WORKSPACE_BUSY"
                | "E_WORKSPACE_DENIED"
                | "E_WORKSPACE_STALE"
                | "E_WORKSPACE_POLICY_CHANGED"
                | "E_WORKSPACE_GENERATION"
                | "E_DAG_STALE_INPUT"
                | "E_DAG_TASK_FAILED"
                | "E_KIT_INACTIVE"
                | "E_WORKSPACE_TOOL_MISSING"
                | "E_DAG_OUTPUT_OCCUPIED" => code,
                _ => "E_WORKSPACE_FAILED",
            };
            let _ = job.publish(json!({"code":safe}));
        }
        result
    }
}
