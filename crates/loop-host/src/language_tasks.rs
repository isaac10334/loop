//! Data-only check recipes for small, closed source projects.
//! Callers supply the complete project snapshot, excluding build output.
//! No discovery result approves a tool or authorizes execution.
use anyhow::{Context, Result, bail, ensure};
use loop_core::{
    json::decode_strict_json,
    task_dag::{TASK_DAG_FORMAT, TaskGraph, TaskNode, TaskPlan, plan_dag},
    workspace::create_source_snapshot,
};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

type Files = BTreeMap<String, String>;

/// Declared local dependency or compiler path alias, relative to the project.
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Edge {
    pub manifest: String,
    pub alias: String,
    pub input: String,
}

#[derive(Debug)]
pub struct Discovery {
    pub plan: TaskPlan,
    pub target: String,
    pub dependencies: BTreeSet<Edge>,
    /// Conventional generated inputs, never instructions to run a generator.
    pub generated: Vec<String>,
    pub locks: Vec<String>,
    /// Content identity, separate from the structural plan digest.
    pub source_digest: String,
}

fn json(files: &Files, path: &str) -> Result<Value> {
    let value = decode_strict_json(
        files
            .get(path)
            .with_context(|| format!("missing {path}"))?
            .as_bytes(),
    )?;
    ensure!(value.is_object(), "expected object in {path}");
    Ok(value)
}

fn relative(manifest: &str, path: &str) -> Result<String> {
    let mut parts: Vec<_> = manifest.split('/').collect();
    parts.pop();
    for part in path.split('/') {
        match part {
            "." => (),
            ".." => {
                parts.pop().context("dependency escapes project")?;
            }
            "" => bail!("expected relative dependency"),
            name => parts.push(name),
        }
    }
    Ok(parts.join("/"))
}

fn cargo(files: &Files, edges: &mut BTreeSet<Edge>) -> Result<()> {
    ensure!(files.contains_key("Cargo.lock"), "missing Cargo.lock");
    ensure!(
        !files
            .keys()
            .any(|path| path.eq_ignore_ascii_case(".cargo/config")
                || path.eq_ignore_ascii_case(".cargo/config.toml")),
        "project Cargo configuration can override the host target"
    );
    let mut pending = vec!["Cargo.toml".to_owned()];
    let mut visited = BTreeSet::new();
    while let Some(manifest) = pending.pop() {
        if !visited.insert(manifest.clone()) {
            continue;
        }
        let doc = files
            .get(&manifest)
            .with_context(|| format!("missing {manifest}"))?
            .parse::<toml::Table>()?;
        ensure!(
            doc.get("package")
                .and_then(|v| v.get("name"))
                .and_then(|v| v.as_str())
                .is_some(),
            "expected Cargo package"
        );
        ensure!(
            ["workspace", "target", "patch", "replace"]
                .iter()
                .all(|k| !doc.contains_key(*k)),
            "expected standalone Cargo package"
        );

        let has_source = if let Some(lib) = doc.get("lib") {
            let path = match lib.get("path") {
                Some(path) => path.as_str().context("expected library path")?,
                None => "src/lib.rs",
            };
            files.contains_key(&relative(&manifest, path)?)
        } else {
            files.contains_key(&relative(&manifest, "src/lib.rs")?)
                || files.contains_key(&relative(&manifest, "src/main.rs")?)
        };
        ensure!(has_source, "missing sources for {manifest}");
        for section in ["dependencies", "build-dependencies", "dev-dependencies"] {
            if let Some(deps) = doc.get(section) {
                for (alias, dep) in deps.as_table().context("expected Cargo dependencies")? {
                    let path = dep
                        .get("path")
                        .context("expected local Cargo path dependency")?;
                    let input = relative(
                        &manifest,
                        &format!(
                            "{}/Cargo.toml",
                            path.as_str().context("expected Cargo path")?
                        ),
                    )?;
                    pending.push(input.clone());
                    edges.insert(Edge {
                        manifest: manifest.clone(),
                        alias: alias.clone(),
                        input,
                    });
                }
            }
        }
    }
    Ok(())
}

fn moon(files: &Files, edges: &mut BTreeSet<Edge>) -> Result<()> {
    // The standalone profile accepts literal name/version declarations only.
    let module = files["moon.mod"].parse::<toml::Table>()?;
    ensure!(
        module
            .keys()
            .all(|key| matches!(key.as_str(), "name" | "version")),
        "unsupported moon.mod declaration"
    );
    let name = module
        .get("name")
        .and_then(|v| v.as_str())
        .context("missing module name")?;
    let mut found = false;
    for manifest in files
        .keys()
        .filter(|p| *p == "moon.pkg" || p.ends_with("/moon.pkg"))
    {
        found = true;
        let text = files[manifest].trim();
        if text.is_empty() {
            continue;
        }
        let imports = text
            .strip_prefix("import")
            .and_then(|s| s.trim().strip_prefix('{'))
            .and_then(|s| s.strip_suffix('}'))
            .context("expected one MoonBit import block")?;
        for item in imports.trim().trim_end_matches(',').split(',') {
            let (path, alias) = item
                .trim()
                .split_once(" @")
                .map_or((item.trim(), None), |(p, a)| (p.trim(), Some(a)));
            let path: String = serde_json::from_str(path)?;
            let alias = alias.unwrap_or_else(|| path.rsplit('/').next().unwrap());
            let local = path
                .strip_prefix(&format!("{name}/"))
                .context("expected local MoonBit import")?;
            let input = format!("{local}/moon.pkg");
            ensure!(files.contains_key(&input), "missing {input}");
            edges.insert(Edge {
                manifest: manifest.clone(),
                alias: alias.into(),
                input,
            });
        }
    }
    ensure!(
        found && files.keys().any(|p| p.ends_with(".mbt")),
        "missing MoonBit package or source"
    );
    Ok(())
}

fn typescript(files: &Files, edges: &mut BTreeSet<Edge>) -> Result<String> {
    let manifest = "tsconfig.json";
    let config = json(files, manifest)?;
    let options = &config["compilerOptions"];
    let target = options["target"]
        .as_str()
        .context("missing TypeScript target")?
        .to_ascii_uppercase();
    ensure!(
        matches!(
            target.as_str(),
            "ES2020" | "ES2021" | "ES2022" | "ES2023" | "ES2024"
        ),
        "unsupported target {target}"
    );
    ensure!(
        config
            .as_object()
            .context("expected tsconfig")?
            .keys()
            .all(|k| matches!(k.as_str(), "files" | "compilerOptions"))
            && options
                .as_object()
                .context("expected compilerOptions")?
                .keys()
                .all(|k| matches!(k.as_str(), "target" | "paths")),
        "expected standalone tsconfig"
    );
    let roots = config["files"]
        .as_array()
        .context("expected explicit TypeScript files")?;
    ensure!(!roots.is_empty(), "empty TypeScript project");
    for root in roots {
        let path = relative(manifest, root.as_str().context("expected file path")?)?;
        ensure!(files.contains_key(&path), "missing {path}");
    }
    if let Some(paths) = options.get("paths") {
        for (alias, values) in paths.as_object().context("expected paths object")? {
            let values = values.as_array().context("expected alias paths")?;
            ensure!(!values.is_empty(), "empty alias paths");
            for value in values {
                let input = relative(manifest, value.as_str().context("expected alias path")?)?;
                ensure!(files.contains_key(&input), "missing {input}");
                edges.insert(Edge {
                    manifest: manifest.into(),
                    alias: alias.clone(),
                    input,
                });
            }
        }
    }
    Ok(target)
}

/// Infer a check from a single root manifest. Pass an empty target to accept
/// the inferred default. All supplied inputs are retained conservatively,
/// including generated sources, build scripts, lockfiles and hidden inputs.
pub fn discover(files: &Files, target: &str) -> Result<Discovery> {
    let snapshot = create_source_snapshot(files.clone(), vec![])?;
    ensure!(
        !files.keys().any(|path| path.starts_with("out/")),
        "out/ is reserved for check receipts"
    );
    let mut dependencies = BTreeSet::new();
    let (tool, inferred, args) = match (
        files.contains_key("Cargo.toml"),
        files.contains_key("moon.mod"),
        files.contains_key("tsconfig.json"),
    ) {
        (true, false, false) => {
            cargo(files, &mut dependencies)?;
            (
                "cargo",
                "host".to_owned(),
                vec![
                    "check",
                    "--offline",
                    "--locked",
                    "--message-format",
                    "short",
                ],
            )
        }
        (false, true, false) => {
            moon(files, &mut dependencies)?;
            (
                "moon",
                "wasm".to_owned(),
                vec!["check", "--target", "wasm", "--output-json"],
            )
        }
        (false, false, true) => (
            "tsc",
            typescript(files, &mut dependencies)?,
            vec!["--pretty", "false", "--noEmit"],
        ),
        _ => bail!("expected one supported project manifest"),
    };
    ensure!(
        target.is_empty() || target == inferred,
        "unsupported target {target} for {tool}"
    );
    let id = format!("{tool}-check");
    let plan = plan_dag(TaskGraph {
        format: TASK_DAG_FORMAT.into(),
        graph_id: id.clone(),
        tasks: vec![TaskNode {
            description: format!("Check {tool} project for {inferred}"),
            tool_id: tool.into(),
            args: args.into_iter().map(String::from).collect(),
            working_dir: ".".into(),
            deps: vec![],
            inputs: files.keys().cloned().collect(),
            outputs: vec![format!("out/{id}.json")],
            network_allowed: false,
            id,
        }],
    })?;
    let mut generated = Vec::new();
    let mut locks = Vec::new();
    for path in files.keys() {
        let name = path.rsplit('/').next().unwrap();
        if matches!(
            name,
            "Cargo.lock"
                | "moon.lock"
                | "bun.lock"
                | "package-lock.json"
                | "pnpm-lock.yaml"
                | "yarn.lock"
        ) {
            locks.push(path.clone());
        }
        if path.split('/').any(|part| part == "generated")
            || name.starts_with("generated.")
            || name.contains(".generated.")
        {
            generated.push(path.clone());
        }
    }
    Ok(Discovery {
        generated,
        locks,
        plan,
        target: inferred,
        dependencies,
        source_digest: snapshot.digest,
    })
}

/// One-based location in a declared project input.
#[derive(Debug, PartialEq, Eq)]
pub struct Diagnostic {
    pub path: String,
    pub line: u32,
    pub column: u32,
    pub message: String,
}

impl Discovery {
    /// Map only reported locations within this snapshot. For absolute paths
    /// pass the compiler working directory, using the compiler's spelling.
    pub fn diagnostics(&self, log: &str, root: &str) -> Vec<Diagnostic> {
        let Some(node) = self.plan.tasks.values().next() else {
            return vec![];
        };
        let root = root.replace('\\', "/");
        log.lines()
            .filter_map(|line| {
                let (file, row, col, message) = match node.tool_id.as_str() {
                    "cargo" => {
                        let (location, message) = line.split_once(": ")?;
                        let (location, col) = location.rsplit_once(':')?;
                        let (file, row) = location.rsplit_once(':')?;
                        (
                            file.to_owned(),
                            row.parse().ok()?,
                            col.parse().ok()?,
                            message.to_owned(),
                        )
                    }
                    "tsc" => {
                        let (location, message) = line.split_once("): ")?;
                        let (file, coords) = location.rsplit_once('(')?;
                        let (row, col) = coords.split_once(',')?;
                        (
                            file.to_owned(),
                            row.parse().ok()?,
                            col.parse().ok()?,
                            message.to_owned(),
                        )
                    }
                    "moon" => {
                        let value = decode_strict_json(line.as_bytes()).ok()?;
                        let (row, col) =
                            value["loc"].as_str()?.split_once('-')?.0.split_once(':')?;
                        (
                            value["path"].as_str()?.to_owned(),
                            row.parse().ok()?,
                            col.parse().ok()?,
                            value["message"].as_str()?.to_owned(),
                        )
                    }
                    _ => return None,
                };
                let file = file.replace('\\', "/");
                let path = file
                    .strip_prefix(&format!("{}/", root.trim_end_matches('/')))
                    .filter(|_| !root.is_empty())
                    .or_else(|| file.strip_prefix("./"))
                    .unwrap_or(&file);
                if row == 0 || col == 0 || !node.inputs.iter().any(|input| input == path) {
                    return None;
                }
                Some(Diagnostic {
                    path: path.into(),
                    line: row,
                    column: col,
                    message,
                })
            })
            .collect()
    }
}
