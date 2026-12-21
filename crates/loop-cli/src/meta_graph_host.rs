//! Native pluggable append-only Truth Store (`LocalTruthStore`) and partial
//! Derived Workspace View host (`loop workspace {ingest, materialize, reconcile, log}`).
//!
//! Treats Git strictly as an ingress/sync view: the append-only hash-chained
//! event log (`events.jsonl`) + content-addressed blob store (`blobs/`) is the
//! primary Source of Truth.

mod decisions;

use anyhow::{Context, Result, ensure};
use clap::{Args, Subcommand};
use loop_core::meta_graph::{
    DerivedViewManifest, GitIngressRef, META_GRAPH_FORMAT, MetaGraphError, NodeKind,
    ReconcileReceipt, TruthEvent, TruthEventKind, TruthStore, WorkspaceGraph, WorkspaceNode,
    create_truth_event, plan_derived_view, reconcile_derived_view, verify_truth_chain,
};
use loop_core::toolchain::bytes_digest;
use loop_host::toolchain_host::file_sha256;
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

/// Manifest filename written into every materialized derived workspace directory.
pub const DERIVED_VIEW_MANIFEST_FILE: &str = ".loop-derived-view.json";

/// CLI options for `loop workspace`.
#[derive(Args)]
pub struct Options {
    #[command(subcommand)]
    pub command: WorkspaceCommand,
}

#[derive(Subcommand)]
pub enum WorkspaceCommand {
    #[command(flatten)]
    Development(crate::workspace::Development),
    /// Propose or preview pinned object replacements from strict JSON on stdin. Never writes a store.
    Selection,
    /// Review and accept object snapshots in a private, single-operator SQLite store.
    Decisions(decisions::Options),
    /// Reconcile pinned local Git and decision-store heads against strict JSON on stdin.
    SyncStatus(decisions::sync::Options),
    /// Ingest a repository checkout into an append-only Truth Store (Git as ingress-only).
    Ingest {
        #[arg(long, default_value = ".")]
        repo: PathBuf,
        #[arg(long, default_value = ".loop/truth")]
        store: PathBuf,
        #[arg(long, default_value = "loop")]
        workspace_id: String,
        #[arg(long, default_value = "git-ingress")]
        actor: String,
        #[arg(long)]
        json: bool,
    },
    /// Materialize a partial scoped subset of nodes (+ declared deps) into an isolated directory.
    Materialize {
        #[arg(long, default_value = ".loop/truth")]
        store: PathBuf,
        #[arg(long, value_delimiter = ',')]
        nodes: Vec<String>,
        #[arg(long)]
        dest: PathBuf,
        #[arg(long)]
        json: bool,
    },
    /// Reconcile edits made inside a derived workspace view back into the append-only Truth Store.
    Reconcile {
        #[arg(long, default_value = ".loop/truth")]
        store: PathBuf,
        #[arg(long)]
        view: PathBuf,
        #[arg(long, default_value = "local-operator")]
        actor: String,
        #[arg(long)]
        json: bool,
    },
    /// Verify and print the append-only hash-chained Truth Store log.
    Log {
        #[arg(long, default_value = ".loop/truth")]
        store: PathBuf,
        #[arg(long)]
        json: bool,
    },
}

/// File-backed append-only Source of Truth store (distinct from `.git`).
pub struct LocalTruthStore {
    root: PathBuf,
}

impl LocalTruthStore {
    pub fn open(root: PathBuf) -> Result<Self> {
        fs::create_dir_all(root.join("blobs"))
            .with_context(|| format!("create truth store at {}", root.display()))?;
        Ok(Self { root })
    }

    fn events_path(&self) -> PathBuf {
        self.root.join("events.jsonl")
    }

    fn graph_path(&self) -> PathBuf {
        self.root.join("graph.json")
    }

    fn blob_path(&self, digest: &str) -> PathBuf {
        let hex = digest.strip_prefix("sha256:").unwrap_or(digest);
        self.root.join("blobs").join(hex)
    }

    /// Store raw bytes content-addressed and return their `sha256:<64 hex>` digest.
    pub fn put_blob(&self, bytes: &[u8]) -> Result<String> {
        let digest = bytes_digest(bytes);
        let path = self.blob_path(&digest);
        if !path.try_exists()? {
            let mut staging = tempfile::NamedTempFile::new_in(self.root.join("blobs"))?;
            staging.write_all(bytes)?;
            staging.as_file().sync_all()?;
            if let Err(error) = staging.persist_noclobber(&path)
                && error.error.kind() != std::io::ErrorKind::AlreadyExists
            {
                return Err(error.into());
            }
        }
        // An existing CAS path is not proof of its contents. In particular a
        // revert must not append a valid event pointing to an unreadable blob.
        self.get_blob(&digest)?;
        Ok(digest)
    }

    /// Read and SHA-256 verify raw bytes from the content-addressed blob store.
    pub fn get_blob(&self, digest: &str) -> Result<Vec<u8>> {
        ensure!(
            loop_core::workspace::is_valid_digest(digest),
            "E_TRUTH_DIGEST"
        );
        let path = self.blob_path(digest);
        ensure!(
            path.symlink_metadata().is_ok_and(|m| m.is_file()),
            "E_TRUTH_BLOB_MISSING: blob {digest} missing at {}",
            path.display()
        );
        let bytes = fs::read(&path)?;
        let actual = bytes_digest(&bytes);
        ensure!(
            actual == digest,
            "E_TRUTH_BLOB_TAMPERED: blob {digest} corrupted on disk (got {actual})"
        );
        Ok(bytes)
    }

    pub fn save_graph(&self, graph: &WorkspaceGraph) -> Result<()> {
        graph.validate()?;
        fs::write(self.graph_path(), serde_json::to_string_pretty(graph)?)?;
        Ok(())
    }

    pub fn load_graph(&self) -> Result<WorkspaceGraph> {
        let raw = fs::read_to_string(self.graph_path())
            .with_context(|| format!("read graph at {}", self.graph_path().display()))?;
        let graph: WorkspaceGraph = serde_json::from_str(&raw)?;
        graph.validate()?;
        Ok(graph)
    }
}

impl TruthStore for LocalTruthStore {
    fn head(&self) -> Result<Option<TruthEvent>, MetaGraphError> {
        let all = self.events()?;
        Ok(all.into_iter().last())
    }

    fn append(&mut self, event: TruthEvent) -> Result<(), MetaGraphError> {
        let mut all = self.events()?;
        all.push(event.clone());
        verify_truth_chain(&all)?;
        let line = serde_json::to_string(&event)
            .map_err(|e| MetaGraphError::Invalid(format!("serialize event: {e}")))?;
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.events_path())
            .map_err(|e| MetaGraphError::Invalid(format!("open events.jsonl: {e}")))?;
        writeln!(file, "{line}")
            .map_err(|e| MetaGraphError::Invalid(format!("append events.jsonl: {e}")))?;
        Ok(())
    }

    fn events(&self) -> Result<Vec<TruthEvent>, MetaGraphError> {
        let path = self.events_path();
        if !path.is_file() {
            return Ok(Vec::new());
        }
        let raw = fs::read_to_string(&path)
            .map_err(|e| MetaGraphError::Invalid(format!("read events.jsonl: {e}")))?;
        let mut out = Vec::new();
        for line in raw.lines() {
            if line.trim().is_empty() {
                continue;
            }
            let ev: TruthEvent = serde_json::from_str(line)
                .map_err(|e| MetaGraphError::ChainBroken(format!("corrupt event jsonl: {e}")))?;
            out.push(ev);
        }
        verify_truth_chain(&out)?;
        Ok(out)
    }
}

fn collect_relative_files(
    repo_root: &Path,
    subdir: &str,
    store: &LocalTruthStore,
    out: &mut BTreeMap<String, String>,
) -> Result<()> {
    let dir = repo_root.join(subdir);
    if !dir.is_dir() {
        return Ok(());
    }
    let mut stack = vec![dir];
    while let Some(current) = stack.pop() {
        for entry in fs::read_dir(&current)? {
            let entry = entry?;
            let path = entry.path();
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str.starts_with('.')
                || name_str == "target"
                || name_str == "node_modules"
                || name_str == "dist"
            {
                continue;
            }
            if path.is_dir() {
                stack.push(path);
            } else if path.is_file() {
                let rel = path
                    .strip_prefix(repo_root)?
                    .to_string_lossy()
                    .replace('\\', "/");
                let bytes = fs::read(&path)?;
                let digest = store.put_blob(&bytes)?;
                out.insert(rel, digest);
            }
        }
    }
    Ok(())
}

fn ingest_file_if_present(
    repo_root: &Path,
    rel: &str,
    store: &LocalTruthStore,
    out: &mut BTreeMap<String, String>,
) -> Result<()> {
    let path = repo_root.join(rel);
    if path.is_file() {
        let bytes = fs::read(&path)?;
        let digest = store.put_blob(&bytes)?;
        out.insert(rel.to_string(), digest);
    }
    Ok(())
}

/// Ingest a Loop repository checkout into `LocalTruthStore` as a portable
/// `WorkspaceGraph` + append-only `IngressSnapshot` truth event.
pub fn ingest_workspace_repo(
    repo_root: &Path,
    store_dir: &Path,
    workspace_id: &str,
    actor: &str,
) -> Result<(WorkspaceGraph, TruthEvent)> {
    let mut store = LocalTruthStore::open(store_dir.to_path_buf())?;
    let mut nodes = BTreeMap::new();

    // 1. Root workspace config node.
    let mut root_files = BTreeMap::new();
    for rel in ["Cargo.toml", "Cargo.lock", "package.json"] {
        ingest_file_if_present(repo_root, rel, &store, &mut root_files)?;
    }
    nodes.insert(
        "root-config".to_string(),
        WorkspaceNode {
            id: "root-config".to_string(),
            kind: NodeKind::RootConfig,
            deps: vec![],
            files: root_files,
        },
    );

    // 2. Contract slices.
    let mut tc_files = BTreeMap::new();
    collect_relative_files(
        repo_root,
        "contracts/workspace-toolchain/wit",
        &store,
        &mut tc_files,
    )?;
    nodes.insert(
        "contract:workspace-toolchain".to_string(),
        WorkspaceNode {
            id: "contract:workspace-toolchain".to_string(),
            kind: NodeKind::Contract,
            deps: vec![],
            files: tc_files,
        },
    );

    let mut dag_files = BTreeMap::new();
    collect_relative_files(
        repo_root,
        "contracts/workspace-dag/wit",
        &store,
        &mut dag_files,
    )?;
    nodes.insert(
        "contract:workspace-dag".to_string(),
        WorkspaceNode {
            id: "contract:workspace-dag".to_string(),
            kind: NodeKind::Contract,
            deps: vec![],
            files: dag_files,
        },
    );

    // 3. Portable `crates/loop-core` slice.
    let mut core_files = BTreeMap::new();
    collect_relative_files(repo_root, "crates/loop-core", &store, &mut core_files)?;
    nodes.insert(
        "crate:loop-core".to_string(),
        WorkspaceNode {
            id: "crate:loop-core".to_string(),
            kind: NodeKind::Crate,
            deps: vec![
                "root-config".to_string(),
                "contract:workspace-toolchain".to_string(),
                "contract:workspace-dag".to_string(),
            ],
            files: core_files,
        },
    );

    // 4. `packages/workspace` slice.
    let mut ws_pkg_files = BTreeMap::new();
    collect_relative_files(repo_root, "packages/workspace", &store, &mut ws_pkg_files)?;
    nodes.insert(
        "package:workspace".to_string(),
        WorkspaceNode {
            id: "package:workspace".to_string(),
            kind: NodeKind::Package,
            deps: vec!["root-config".to_string()],
            files: ws_pkg_files,
        },
    );

    // 5. `crates/loop-host` slice (intentionally separate so partial views of `loop-core` exclude it!).
    let mut host_files = BTreeMap::new();
    ingest_file_if_present(
        repo_root,
        "crates/loop-host/Cargo.toml",
        &store,
        &mut host_files,
    )?;
    ingest_file_if_present(
        repo_root,
        "crates/loop-host/src/lib.rs",
        &store,
        &mut host_files,
    )?;
    if !host_files.is_empty() {
        nodes.insert(
            "crate:loop-host".to_string(),
            WorkspaceNode {
                id: "crate:loop-host".to_string(),
                kind: NodeKind::Crate,
                deps: vec!["root-config".to_string(), "crate:loop-core".to_string()],
                files: host_files,
            },
        );
    }

    let ingress_rev = std::process::Command::new("git")
        .current_dir(repo_root)
        .args(["rev-parse", "HEAD"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());

    let graph = WorkspaceGraph {
        format: META_GRAPH_FORMAT.to_string(),
        workspace_id: workspace_id.to_string(),
        ingress: ingress_rev.map(|revision| GitIngressRef {
            revision,
            branch: None,
        }),
        nodes,
    };

    let head = store.head()?;
    let scope_nodes: Vec<String> = graph.nodes.keys().cloned().collect();
    let event = create_truth_event(
        head.as_ref(),
        TruthEventKind::IngressSnapshot,
        actor,
        &graph,
        scope_nodes,
        vec![],
    )?;
    store.append(event.clone())?;
    store.save_graph(&graph)?;
    Ok((graph, event))
}

/// Materialize ONLY `selected_nodes` + their declared dependencies into `dest_dir`.
pub fn materialize_partial_view(
    store_dir: &Path,
    selected_nodes: Vec<String>,
    dest_dir: &Path,
) -> Result<DerivedViewManifest> {
    let store = LocalTruthStore::open(store_dir.to_path_buf())?;
    let graph = store.load_graph()?;
    let head = store
        .head()?
        .context("E_TRUTH_EMPTY: truth store has no events; run `loop workspace ingest` first")?;
    let manifest = plan_derived_view(&graph, &head, selected_nodes)?;

    fs::create_dir_all(dest_dir)?;
    for (rel, digest) in &manifest.files {
        let bytes = store.get_blob(digest)?;
        let out_path = dest_dir.join(rel);
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&out_path, &bytes)?;
    }

    let manifest_path = dest_dir.join(DERIVED_VIEW_MANIFEST_FILE);
    fs::write(&manifest_path, serde_json::to_string_pretty(&manifest)?)?;
    Ok(manifest)
}

/// Scan `view_dir`, reconcile edits against `LocalTruthStore`, persist new blobs,
/// append a hash-chained `PartialReconcile` event, and return `(TruthEvent, ReconcileReceipt)`.
pub fn reconcile_view(
    store_dir: &Path,
    view_dir: &Path,
    actor: &str,
) -> Result<(TruthEvent, ReconcileReceipt)> {
    let mut store = LocalTruthStore::open(store_dir.to_path_buf())?;
    let mut graph = store.load_graph()?;
    let head = store
        .head()?
        .context("E_TRUTH_EMPTY: truth store has no events")?;

    let manifest_path = view_dir.join(DERIVED_VIEW_MANIFEST_FILE);
    let raw_manifest = fs::read_to_string(&manifest_path).with_context(|| {
        format!(
            "derived view manifest missing at {}",
            manifest_path.display()
        )
    })?;
    let manifest: DerivedViewManifest = serde_json::from_str(&raw_manifest)?;

    // Scan observed files in derived view (skipping hidden metadata, target/, out/, node_modules/).
    let mut observed = BTreeMap::new();
    let mut stack = vec![view_dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        for entry in fs::read_dir(&current)? {
            let entry = entry?;
            let path = entry.path();
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str.starts_with('.')
                || name_str == "target"
                || name_str == "out"
                || name_str == "node_modules"
            {
                continue;
            }
            if path.is_dir() {
                stack.push(path);
            } else if path.is_file() {
                let rel = path
                    .strip_prefix(view_dir)?
                    .to_string_lossy()
                    .replace('\\', "/");
                let sha = file_sha256(&path)?;
                observed.insert(rel, sha);
            }
        }
    }

    let (event, receipt) = reconcile_derived_view(&mut graph, &head, &manifest, &observed, actor)?;

    // Persist new/modified file blobs into CAS before appending truth event.
    for ch in &receipt.changes {
        if let Some(expected_sha) = &ch.after_sha256 {
            let bytes = fs::read(view_dir.join(&ch.path))?;
            let stored_sha = store.put_blob(&bytes)?;
            ensure!(
                &stored_sha == expected_sha,
                "E_RECONCILE_CONFLICT: file '{}' changed during reconcile",
                ch.path
            );
        }
    }

    store.append(event.clone())?;
    store.save_graph(&graph)?;

    // Advance derived view manifest to the new reconciled base event.
    let updated_manifest = plan_derived_view(&graph, &event, manifest.selected_nodes.clone())?;
    fs::write(
        &manifest_path,
        serde_json::to_string_pretty(&updated_manifest)?,
    )?;

    Ok((event, receipt))
}

/// Execute `loop workspace ...`.
pub fn execute(options: Options) -> Result<()> {
    match options.command {
        WorkspaceCommand::Development(command) => command.run(),
        WorkspaceCommand::Decisions(options) => decisions::execute(options),
        WorkspaceCommand::SyncStatus(options) => decisions::sync::execute(options),
        WorkspaceCommand::Selection => {
            use loop_core::selection::{MAX_INPUT, evaluate};
            use std::io::Read;
            let mut input = Vec::new();
            std::io::stdin()
                .lock()
                .take(MAX_INPUT as u64 + 1)
                .read_to_end(&mut input)?;
            match evaluate(&input) {
                Ok(bytes) => {
                    std::io::stdout().lock().write_all(&bytes)?;
                    Ok(())
                }
                Err(reason) => {
                    println!(
                        "{}",
                        serde_json::json!({"status":"refused", "finding":reason})
                    );
                    anyhow::bail!("object selection refused")
                }
            }
        }
        WorkspaceCommand::Ingest {
            repo,
            store,
            workspace_id,
            actor,
            json,
        } => {
            let repo = repo.canonicalize().unwrap_or(repo);
            let (graph, event) = ingest_workspace_repo(&repo, &store, &workspace_id, &actor)?;
            let out = serde_json::json!({
                "workspaceId": graph.workspace_id,
                "nodeCount": graph.nodes.len(),
                "nodes": graph.nodes.keys().collect::<Vec<_>>(),
                "ingress": graph.ingress,
                "event": event,
            });
            if json {
                println!("{}", serde_json::to_string(&out)?);
            } else {
                println!("{}", serde_json::to_string_pretty(&out)?);
            }
            Ok(())
        }
        WorkspaceCommand::Materialize {
            store,
            nodes,
            dest,
            json,
        } => {
            let manifest = materialize_partial_view(&store, nodes, &dest)?;
            if json {
                println!("{}", serde_json::to_string(&manifest)?);
            } else {
                println!("{}", serde_json::to_string_pretty(&manifest)?);
            }
            Ok(())
        }
        WorkspaceCommand::Reconcile {
            store,
            view,
            actor,
            json,
        } => {
            let (event, receipt) = reconcile_view(&store, &view, &actor)?;
            let out = serde_json::json!({
                "event": event,
                "receipt": receipt,
            });
            if json {
                println!("{}", serde_json::to_string(&out)?);
            } else {
                println!("{}", serde_json::to_string_pretty(&out)?);
            }
            Ok(())
        }
        WorkspaceCommand::Log { store, json } => {
            let truth = LocalTruthStore::open(store)?;
            let events = truth.events()?;
            verify_truth_chain(&events)?;
            let out = serde_json::json!({
                "verified": true,
                "count": events.len(),
                "events": events,
            });
            if json {
                println!("{}", serde_json::to_string(&out)?);
            } else {
                println!("{}", serde_json::to_string_pretty(&out)?);
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use loop_core::meta_graph::FileChangeKind;
    use loop_core::task_dag::{CancellationToken, WorkspaceContext};
    use loop_core::toolchain::{
        ApprovalPolicy, ExecutionGrant, ExecutionMode, TOOLCHAIN_MANIFEST_FORMAT, ToolPin,
        ToolchainManifest, ToolchainRegistry,
    };
    use loop_host::dag_host::{
        compute_workspace_root_digest, current_platform, execute_dag_plan, load_and_plan,
        verify_dag_outputs,
    };
    use loop_host::toolchain_host::{HermeticFixtureToolchainProvider, HostExecutionContext};
    use tempfile::TempDir;

    fn write_fixture_tool(dir: &Path, tool_id: &str, body: &str) -> (String, String) {
        fs::create_dir_all(dir).unwrap();
        let archive_bytes = format!("archive-{tool_id}").into_bytes();
        fs::write(dir.join("archive.bin"), &archive_bytes).unwrap();
        let archive_sha = bytes_digest(&archive_bytes);
        let bin_path = if cfg!(windows) {
            dir.join(format!("{tool_id}.cmd"))
        } else {
            dir.join(tool_id)
        };
        fs::write(&bin_path, body.as_bytes()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&bin_path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let bin_sha = file_sha256(&bin_path).unwrap();
        (archive_sha, bin_sha)
    }

    #[test]
    fn reverted_source_does_not_accept_a_damaged_prior_blob() {
        let temp = tempfile::tempdir().unwrap();
        let store = LocalTruthStore::open(temp.path().into()).unwrap();
        let digest = store.put_blob(b"original").unwrap();
        assert_eq!(store.put_blob(b"original").unwrap(), digest);
        fs::write(store.blob_path(&digest), b"damaged").unwrap();
        let error = store.put_blob(b"original").unwrap_err();
        assert!(error.to_string().contains("E_TRUTH_BLOB_TAMPERED"));
        assert_eq!(fs::read(store.blob_path(&digest)).unwrap(), b"damaged");
    }

    #[test]
    fn partial_derived_view_runs_pr2_dag_invalidates_cache_on_edit_and_reconciles() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let repo_root = manifest_dir.parent().unwrap().parent().unwrap();
        let planner_wasm = repo_root.join(
            "contracts/workspace-dag/repo-dag-planner/target/wasm32-wasip2/release/loop_repo_dag_planner.wasm",
        );
        if !planner_wasm.is_file() {
            eprintln!("SKIP: build repo-dag-planner wasm first");
            return;
        }

        let tmp = TempDir::new().unwrap();
        let store_dir = tmp.path().join("truth-store");
        let view_dir = tmp.path().join("derived-view");
        let cache_dir = tmp.path().join("cache");
        let fixture_dir = tmp.path().join("fixtures");

        // 1. Ingest the real Loop repo into the append-only Truth Store (distinct from .git).
        let (graph, genesis) =
            ingest_workspace_repo(repo_root, &store_dir, "loop", "git-ingress").unwrap();
        assert_eq!(genesis.seq, 1);
        assert!(graph.nodes.contains_key("crate:loop-host"));

        // 2. Materialize ONLY `crate:loop-core` + `package:workspace` (excluding `crate:loop-host`!).
        let view_manifest = materialize_partial_view(
            &store_dir,
            vec!["crate:loop-core".into(), "package:workspace".into()],
            &view_dir,
        )
        .unwrap();
        assert!(view_dir.join("crates/loop-core/src/lib.rs").is_file());
        assert!(
            view_dir
                .join("contracts/workspace-toolchain/wit/toolchain.wit")
                .is_file()
        );
        assert!(view_dir.join("packages/workspace/src/index.ts").is_file());
        assert!(
            !view_dir.join("crates/loop-host/Cargo.toml").exists(),
            "unrelated crate:loop-host must NOT be materialized in partial slice"
        );
        assert!(
            !view_dir.join(".git").exists(),
            "derived view must not require .git"
        );

        // 3. Run PR 2's code-defined Wasm Component Task DAG directly inside the derived view!
        let platform = current_platform();
        let root_digest = compute_workspace_root_digest(&view_dir).unwrap();
        let ctx = WorkspaceContext {
            workspace_name: "loop-partial".into(),
            root_digest: root_digest.clone(),
            platform: platform.into(),
            js_runtime: "bun".into(),
        };
        let (planner_sha, plan) = load_and_plan(&planner_wasm, None, &ctx).unwrap();

        let cargo_body = if cfg!(windows) {
            "@echo off\r\necho derived-cargo-ok\r\n"
        } else {
            "#!/bin/sh\necho derived-cargo-ok\n"
        };
        let bun_body = if cfg!(windows) {
            "@echo off\r\necho derived-bun-ok\r\n"
        } else {
            "#!/bin/sh\necho derived-bun-ok\n"
        };
        let (cargo_arc, cargo_bin) = write_fixture_tool(
            &fixture_dir.join(format!("cargo-1.98.0-{platform}")),
            "cargo",
            cargo_body,
        );
        let (bun_arc, bun_bin) = write_fixture_tool(
            &fixture_dir.join(format!("bun-1.3.14-{platform}")),
            "bun",
            bun_body,
        );
        let mut tools = BTreeMap::new();
        tools.insert(
            "cargo".into(),
            ToolPin {
                tool_id: "cargo".into(),
                version: "1.98.0".into(),
                platform: platform.into(),
                provider_id: "local-fixture".into(),
                archive_sha256: cargo_arc,
                binary_sha256: cargo_bin,
                source_uri: None,
            },
        );
        tools.insert(
            "bun".into(),
            ToolPin {
                tool_id: "bun".into(),
                version: "1.3.14".into(),
                platform: platform.into(),
                provider_id: "local-fixture".into(),
                archive_sha256: bun_arc,
                binary_sha256: bun_bin,
                source_uri: None,
            },
        );
        let manifest = ToolchainManifest {
            format: TOOLCHAIN_MANIFEST_FORMAT.into(),
            tools,
        };
        let mut approvals = ApprovalPolicy::default();
        for pin in manifest.tools.values() {
            approvals.approve_pin(pin, "operator").unwrap();
        }
        let mut reg = ToolchainRegistry::new();
        reg.register(Box::new(HermeticFixtureToolchainProvider::new(
            cache_dir.clone(),
            fixture_dir,
        )))
        .unwrap();
        let exec_ctx = HostExecutionContext::new(reg);
        let grant = ExecutionGrant::for_approved_policy("g-derived", ExecutionMode::Online);
        let cancel = CancellationToken::new();

        let rcpt1 = execute_dag_plan(
            &plan,
            &planner_sha,
            &root_digest,
            "bun",
            &view_dir,
            &cache_dir,
            &manifest,
            &approvals,
            &grant,
            &exec_ctx,
            &cancel,
        )
        .unwrap();
        verify_dag_outputs(&rcpt1, &plan, &view_dir).unwrap();

        // 4. Edit one file inside the derived view -> invalidates DAG cache & receipt!
        let target_file = view_dir.join("crates/loop-core/src/lib.rs");
        let original = fs::read_to_string(&target_file).unwrap();
        fs::write(
            &target_file,
            format!("{original}\n// derived-view edit proof\n"),
        )
        .unwrap();

        let rcpt2 = execute_dag_plan(
            &plan,
            &planner_sha,
            &root_digest,
            "bun",
            &view_dir,
            &cache_dir,
            &manifest,
            &approvals,
            &grant,
            &exec_ctx,
            &cancel,
        )
        .unwrap();
        assert!(
            !rcpt2.tasks[0].cache_hit,
            "edited derived-view input must invalidate cache"
        );
        assert_ne!(rcpt2.receipt_digest, rcpt1.receipt_digest);

        // 5. Reconcile the edit back into the append-only Truth Store!
        let (ev2, reconcile_rcpt) =
            reconcile_view(&store_dir, &view_dir, "derived-author").unwrap();
        assert_eq!(ev2.seq, 2);
        assert_eq!(
            ev2.prev_digest.as_deref(),
            Some(genesis.event_digest.as_str())
        );
        assert_eq!(reconcile_rcpt.view_digest, view_manifest.view_digest);
        assert_eq!(reconcile_rcpt.changes.len(), 1);
        assert_eq!(reconcile_rcpt.changes[0].kind, FileChangeKind::Modify);
        assert_eq!(
            reconcile_rcpt.changes[0].path,
            "crates/loop-core/src/lib.rs"
        );

        // Verify full append-only chain integrity.
        let store = LocalTruthStore::open(store_dir).unwrap();
        let all_events = store.events().unwrap();
        assert_eq!(all_events.len(), 2);
        verify_truth_chain(&all_events).unwrap();
    }
}
