use super::{DAG_CHECK, Receipt, Refusal, Request, discover_catalog, plan_check_graph};
use crate::json::decode_strict_json;
use crate::meta_graph::{TruthEventKind, WorkspaceGraph, create_truth_event, plan_derived_view};
use crate::task_dag::{TaskGraph, TaskPlan};
use crate::toolchain::validate_identifier;
use crate::workspace::content_digest;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Bound::{Included, Unbounded};

const MAX_ENTRIES: usize = 16_384;
const DIRECTORY: &str = "directory";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Selection {
    workspace: WorkspaceGraph,
    selected_nodes: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    provider: String,
    planner: String,
    runtime: Option<String>,
    graph: TaskGraph,
}

fn encode(value: &impl Serialize) -> Result<String, Refusal> {
    serde_json::to_string(value).map_err(|_| Refusal::InvalidInput)
}

pub(super) fn plan(query: &Request) -> Result<Receipt, Refusal> {
    for (document, pin) in [
        (&query.selection, &query.revision),
        (&query.catalog, &query.catalog_revision),
        (&query.graph, &query.graph_revision),
    ] {
        if content_digest(document) != *pin {
            return Err(Refusal::StaleRevision);
        }
    }
    let binding = discover_catalog(&query.catalog)
        .map_err(|_| Refusal::InvalidCatalog)?
        .into_iter()
        .find(|b| b.id == query.task)
        .ok_or(Refusal::MissingTask)?;
    if binding.provider != DAG_CHECK || binding.profile.is_some() {
        return Err(Refusal::WrongProvider);
    }
    let mut profiles = BTreeSet::new();
    for profile in &query.profiles {
        if validate_identifier("tool_id", profile).is_err() || !profiles.insert(profile) {
            return Err(Refusal::InvalidInput);
        }
    }
    let graph = decode_strict_json(query.graph.as_bytes()).map_err(|_| Refusal::InvalidGraph)?;
    if !graph["graph"]["tasks"]
        .as_array()
        .is_some_and(|tasks| tasks.iter().all(|t| t.is_object()))
    {
        return Err(Refusal::InvalidGraph);
    }
    let envelope: Envelope = serde_json::from_value(graph).map_err(|_| Refusal::InvalidGraph)?;
    if envelope.provider != binding.provider {
        return Err(Refusal::WrongProvider);
    }
    let plan = plan_check_graph(
        envelope.graph,
        &envelope.planner,
        envelope.runtime.as_deref(),
        binding.recipe.as_ref(),
    )?;
    if plan
        .required_tools
        .iter()
        .any(|tool| !profiles.contains(tool))
    {
        return Err(Refusal::MissingCapability);
    }

    let selection =
        decode_strict_json(query.selection.as_bytes()).map_err(|_| Refusal::InvalidInput)?;
    let workspace = &selection["workspace"];
    if !workspace["nodes"]
        .as_object()
        .is_some_and(|nodes| nodes.values().all(|n| n.is_object()))
        || workspace["ingress"].is_array()
    {
        return Err(Refusal::InvalidInput);
    }
    let Selection {
        workspace,
        mut selected_nodes,
    } = serde_json::from_value(selection).map_err(|_| Refusal::InvalidInput)?;
    selected_nodes.sort();
    if selected_nodes.windows(2).any(|pair| pair[0] == pair[1]) {
        return Err(Refusal::InvalidInput);
    }
    let genesis = create_truth_event(
        None,
        TruthEventKind::IngressSnapshot,
        "workspace-preview",
        &workspace,
        workspace.nodes.keys().cloned().collect(),
        vec![],
    )
    .map_err(|_| Refusal::InvalidGraph)?;
    check_workspace_cycles(&workspace)?;
    let files = index_files(&workspace)?;
    let view = plan_derived_view(&workspace, &genesis, selected_nodes)
        .map_err(|_| Refusal::IncompleteSelection)?;
    let inputs = project(&plan, &files, &view.files)?;
    let fingerprint = content_digest(&encode(&(
        "loop-workspace-preview-v1",
        &query.revision,
        &query.catalog_revision,
        &query.graph_revision,
        &query.task,
        profiles,
        envelope.planner,
        &plan.graph_digest,
        &view.view_digest,
        content_digest(&inputs),
    ))?);
    Ok(Receipt {
        plan: encode(&plan)?,
        view: encode(&view)?,
        inputs,
        fingerprint,
    })
}

// The view resolver permits cycles. Peel leaves iteratively across the entire
// validated workspace, including components outside the current selection.
fn check_workspace_cycles(workspace: &WorkspaceGraph) -> Result<(), Refusal> {
    let mut users: BTreeMap<_, usize> = workspace.nodes.keys().map(|id| (id, 0)).collect();
    for node in workspace.nodes.values() {
        for dep in &node.deps {
            *users.get_mut(dep).ok_or(Refusal::InvalidGraph)? += 1;
        }
    }
    let mut leaves: Vec<_> = users
        .iter()
        .filter_map(|(&id, &n)| (n == 0).then_some(id))
        .collect();
    while let Some(id) = leaves.pop() {
        for dep in &workspace.nodes[id].deps {
            let count = users.get_mut(dep).ok_or(Refusal::InvalidGraph)?;
            *count -= 1;
            if *count == 0 {
                leaves.push(dep);
            }
        }
    }
    if users.values().any(|&n| n != 0) {
        return Err(Refusal::Cycle);
    }
    Ok(())
}

type Tree<'a> = BTreeMap<&'a str, &'a str>;

// Index implied directories too, so file/directory collisions and differently
// cased ancestors cannot acquire different meanings on another host.
fn index_files(workspace: &WorkspaceGraph) -> Result<Tree<'_>, Refusal> {
    let mut files = Tree::new();
    let mut folded = BTreeSet::new();
    for node in workspace.nodes.values() {
        for (path, digest) in &node.files {
            let dirs = path
                .match_indices('/')
                .map(|(end, _)| (&path[..end], DIRECTORY));
            for (name, value) in dirs.chain([(path.as_str(), digest.as_str())]) {
                if value == DIRECTORY && files.get(name) == Some(&DIRECTORY) {
                    continue;
                }
                if !folded.insert(name.to_ascii_lowercase()) {
                    return Err(Refusal::InvalidGraph);
                }
                if files.len() == MAX_ENTRIES {
                    return Err(Refusal::Limit);
                }
                files.insert(name, value);
            }
        }
    }
    Ok(files)
}

fn project(
    plan: &TaskPlan,
    files: &Tree<'_>,
    selected: &BTreeMap<String, String>,
) -> Result<String, Refusal> {
    let mut snapshots = BTreeMap::new();
    let mut remaining = MAX_ENTRIES;
    for (id, task) in &plan.tasks {
        let mut snapshot = Tree::new();
        for input in &task.inputs {
            let entry = files
                .get_key_value(input.as_str())
                .ok_or(Refusal::IncompleteSelection)?;
            let prefix = format!("{input}/");
            let children = files
                .range::<str, _>((Included(prefix.as_str()), Unbounded))
                .take_while(|(path, _)| path.starts_with(&prefix));
            // Charge visits, including repeated expansions through overlapping roots.
            for (&path, &digest) in std::iter::once(entry).chain(children) {
                remaining = remaining.checked_sub(1).ok_or(Refusal::Limit)?;
                if digest != DIRECTORY && !selected.contains_key(path) {
                    return Err(Refusal::IncompleteSelection);
                }
                snapshot.insert(path, digest);
            }
        }
        snapshots.insert(id, snapshot);
    }
    encode(&snapshots)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn request() -> Request {
        let selection = json!({
            "workspace": {
                "format":"loop-meta-graph-v1","workspaceId":"example","nodes":{
                    "app":{"id":"app","kind":"package","deps":["lib"],
                           "files":{"src/main":content_digest("main")}},
                    "lib":{"id":"lib","kind":"crate","deps":[],
                           "files":{"src/lib/mod":content_digest("lib")}},
                    "doc":{"id":"doc","kind":"contract","deps":[],
                           "files":{"readme":content_digest("doc")}}
                }
            }, "selectedNodes":["app"]
        })
        .to_string();
        let graph = json!({
            "provider":DAG_CHECK,"planner":content_digest("planner"),
            "graph":{"format":"loop-task-dag-v1","graphId":"check","tasks":[{
                "id":"build","description":"","toolId":"cargo","args":[],
                "workingDir":".","deps":[],"inputs":["src"],"outputs":[],"networkAllowed":false
            }]}
        })
        .to_string();
        let catalog =
            json!({"version":1,"tasks":[{"id":"check","provider":DAG_CHECK}]}).to_string();
        Request {
            revision: content_digest(&selection),
            selection,
            graph_revision: content_digest(&graph),
            graph,
            catalog_revision: content_digest(&catalog),
            catalog,
            task: "check".into(),
            profiles: vec!["cargo".into(), "bun".into()],
        }
    }

    fn change(document: &mut String, pin: &mut String, edit: impl FnOnce(&mut Value)) {
        let mut data = decode_strict_json(document.as_bytes()).unwrap();
        edit(&mut data);
        *document = data.to_string();
        *pin = content_digest(document);
    }

    #[test]
    fn unknown_task_is_refused_before_decoding_unrelated_graph() {
        let mut query = request();
        query.task = "missing".into();
        query.graph = "{}".into();
        query.graph_revision = content_digest(&query.graph);
        assert_eq!(plan(&query).err(), Some(Refusal::MissingTask));
    }

    #[test]
    fn checks_each_revision_before_strict_decoding() {
        let mut query = request();
        query.graph = query.graph.replacen('{', r#"{"provider":"other","#, 1);
        assert_eq!(plan(&query).err(), Some(Refusal::StaleRevision));
        query.graph_revision = content_digest(&query.graph);
        assert_eq!(plan(&query).err(), Some(Refusal::InvalidGraph));

        let mut query = request();
        query.catalog.push(' ');
        assert_eq!(plan(&query).err(), Some(Refusal::StaleRevision));
        query.catalog_revision = content_digest(&query.catalog);
        query.selection = query.selection.replacen('{', r#"{"selectedNodes":[],"#, 1);
        query.revision = content_digest(&query.selection);
        assert_eq!(plan(&query).err(), Some(Refusal::InvalidInput));
    }

    #[test]
    fn projects_transitive_inputs_and_binds_available_tools_and_exact_bytes() {
        let mut query = request();
        let receipt = plan(&query).unwrap();
        assert_eq!(
            decode_strict_json(receipt.inputs.as_bytes()).unwrap(),
            json!({
                "build":{"src":"directory","src/lib":"directory",
                         "src/main":content_digest("main"),"src/lib/mod":content_digest("lib")}
            })
        );
        query.profiles.reverse();
        assert_eq!(plan(&query).unwrap().fingerprint, receipt.fingerprint);
        query.profiles.remove(0);
        assert_ne!(plan(&query).unwrap().fingerprint, receipt.fingerprint);
        query.profiles.push("bun".into());
        query.selection.push(' ');
        assert_eq!(plan(&query).err(), Some(Refusal::StaleRevision));
        query.revision = content_digest(&query.selection);
        assert_ne!(plan(&query).unwrap().fingerprint, receipt.fingerprint);
    }

    #[test]
    fn denies_hidden_files_aliases_and_workspace_cycles_outside_selection() {
        for (path, refusal) in [
            ("src/hidden", Refusal::IncompleteSelection),
            ("src/main", Refusal::InvalidGraph),
            ("SRC/other", Refusal::InvalidGraph),
            ("src", Refusal::InvalidGraph),
        ] {
            let mut query = request();
            change(&mut query.selection, &mut query.revision, |data| {
                data["workspace"]["nodes"]["doc"]["files"][path] = json!(content_digest("doc"));
            });
            assert_eq!(plan(&query).err(), Some(refusal));
        }
        let mut query = request();
        change(&mut query.selection, &mut query.revision, |data| {
            data["workspace"]["nodes"]["doc"]["deps"] = json!(["doc"]);
        });
        assert_eq!(plan(&query).err(), Some(Refusal::Cycle));
    }

    #[test]
    fn denies_missing_tools_invalid_dags_and_mismatched_providers() {
        let mut query = request();
        query.profiles.clear();
        assert_eq!(plan(&query).err(), Some(Refusal::MissingCapability));
        for (key, value, refusal) in [
            ("deps", json!(["build"]), Refusal::Cycle),
            ("deps", json!(["unknown"]), Refusal::InvalidGraph),
            ("inputs", json!(["missing"]), Refusal::IncompleteSelection),
            ("inputs", json!(["src", "src"]), Refusal::InvalidGraph),
        ] {
            let mut query = request();
            change(&mut query.graph, &mut query.graph_revision, |data| {
                data["graph"]["tasks"][0][key] = value;
            });
            assert_eq!(plan(&query).err(), Some(refusal));
        }
        let mut query = request();
        change(&mut query.graph, &mut query.graph_revision, |data| {
            data["provider"] = json!("local:dag-verify@1");
        });
        assert_eq!(plan(&query).err(), Some(Refusal::WrongProvider));
    }

    #[test]
    fn a_rehashed_envelope_cannot_override_an_aliased_recipe() {
        let mut query = request();
        let old = plan(&query).unwrap();
        let baseline: TaskPlan = serde_json::from_str(&old.plan).unwrap();
        change(&mut query.catalog, &mut query.catalog_revision, |doc| {
            doc["tasks"][0]["aliases"] = json!(["local-check"]);
            doc["tasks"][0]["recipe"] = json!({
                "plannerSha256": content_digest("planner"), "runtime": "bun",
                "graphDigest": baseline.graph_digest, "inputs": ["src"],
            });
        });
        assert_eq!(plan(&query).err(), Some(Refusal::WrongProvider));
        change(&mut query.graph, &mut query.graph_revision, |doc| {
            doc["runtime"] = json!("bun");
        });
        let canonical = plan(&query).unwrap();
        query.task = "local-check".into();
        let alias = plan(&query).unwrap();
        assert_eq!(alias.plan, old.plan);
        assert_eq!(alias.inputs, canonical.inputs);
        assert_ne!(alias.fingerprint, canonical.fingerprint);
        for (field, value, refusal) in [
            ("args", json!(["--other"]), Refusal::StaleRevision),
            (
                "inputs",
                json!(["src", "private"]),
                Refusal::IncompleteSelection,
            ),
            ("inputs", json!([]), Refusal::IncompleteSelection),
            ("inputs", json!(["src", "src"]), Refusal::InvalidGraph),
            ("deps", json!(["build"]), Refusal::Cycle),
        ] {
            let mut altered = query.clone();
            change(&mut altered.graph, &mut altered.graph_revision, |doc| {
                doc["graph"]["tasks"][0][field] = value;
            });
            assert_eq!(plan(&altered).err(), Some(refusal));
        }
    }

    #[test]
    fn native_and_portable_reviews_apply_the_encoded_envelope_limit() {
        use crate::workspace_preview::{MAX_DOCUMENT, Recipe, encode_check_graph};
        let mut envelope: Envelope = serde_json::from_str(&request().graph).unwrap();
        let pin = &envelope.planner;
        let runtime = Some("bun");
        let overhead = encode_check_graph(&envelope.graph, pin, runtime)
            .unwrap()
            .len();
        envelope.graph.tasks[0].description = "x".repeat(MAX_DOCUMENT - overhead);
        let expected = crate::task_dag::plan_dag(envelope.graph.clone()).unwrap();
        let recipe = Recipe {
            planner_sha256: pin.clone(),
            runtime: "bun".into(),
            graph_digest: expected.graph_digest.clone(),
            inputs: vec!["src".into()],
        };
        assert_eq!(
            encode_check_graph(&envelope.graph, pin, runtime)
                .unwrap()
                .len(),
            MAX_DOCUMENT
        );
        assert_eq!(
            plan_check_graph(envelope.graph.clone(), pin, runtime, Some(&recipe)),
            Ok(expected)
        );
        envelope.graph.tasks[0].description.push('"');
        assert_eq!(
            encode_check_graph(&envelope.graph, pin, runtime),
            Err(Refusal::Limit)
        );
        assert_eq!(
            plan_check_graph(envelope.graph, pin, runtime, Some(&recipe)),
            Err(Refusal::Limit)
        );
    }

    #[test]
    fn bounds_directory_expansion_across_tasks() {
        let mut query = request();
        change(&mut query.selection, &mut query.revision, |data| {
            let digest = json!(content_digest("x"));
            for i in 0..128 {
                data["workspace"]["nodes"]["app"]["files"][format!("src/{i}")] = digest.clone();
            }
        });
        change(&mut query.graph, &mut query.graph_revision, |data| {
            let mut task = data["graph"]["tasks"][0].clone();
            let tasks = data["graph"]["tasks"].as_array_mut().unwrap();
            for i in 1..128 {
                task["id"] = json!(format!("build{i}"));
                tasks.push(task.clone());
            }
        });
        assert_eq!(plan(&query).err(), Some(Refusal::Limit));
    }
}
