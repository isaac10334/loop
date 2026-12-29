//! Data-only named task discovery and preview. A host supplies pinned source
//! observations. No receipt authorizes reading the named files or running tools.
use crate::json::decode_strict_json;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

mod plan;
mod recipe;
pub use recipe::{Recipe, encode_check_graph, plan_check_graph};

pub const DAG_CHECK: &str = "local:dag-check@1";
pub const DAG_VERIFY: &str = "local:dag-verify@1";
pub const INSPECT: &str = "local:manifest@1";
pub const COMPONENT: &str = "local:component@1";
pub const REHEARSAL: &str = "local:rehearsal@1";
pub const ROLLOUT: &str = "local:registry-rollout@1";
pub const MAX_CATALOG: usize = 64 * 1024;
pub const MAX_DOCUMENT: usize = 1024 * 1024;
pub const MAX_RECEIPT: usize = 4 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Catalog {
    version: u32,
    tasks: Vec<DiscoveredBinding>,
}

/// A literal binding. Only the host can enable an implementation.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Binding {
    pub id: String,
    pub provider: String,
    pub profile: Option<String>,
}

/// A literal task or one of its local names. An alias carries the same recipe
/// and never redirects through another alias.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DiscoveredBinding {
    pub id: String,
    pub provider: String,
    pub profile: Option<String>,
    pub recipe: Option<Recipe>,
    #[serde(default)]
    aliases: Vec<String>,
    /// Set by discovery only, never accepted as an authored redirect.
    #[serde(skip)]
    pub alias_of: Option<String>,
}

/// Built-in literal bindings that request only reads from the local host.
pub fn read_provider(provider: &str) -> bool {
    matches!(provider, INSPECT | REHEARSAL | ROLLOUT | DAG_VERIFY)
}

/// Preserve the original three-field API. An older caller must not silently
/// discard recipe pins, even for an unselected binding.
pub fn parse_catalog(source: &str) -> Result<Vec<Binding>, String> {
    discover_catalog(source)?
        .into_iter()
        .map(|b| {
            if b.recipe.is_some() {
                return Err("E_TASK_SCHEMA: use discover_catalog for pinned recipes".into());
            }
            Ok(Binding {
                id: b.id,
                provider: b.provider,
                profile: b.profile,
            })
        })
        .collect()
}

/// Parse the common, inert catalog. Preserve the CLI's reserved intents and
/// validate the entire namespace before selecting a task.
pub fn discover_catalog(source: &str) -> Result<Vec<DiscoveredBinding>, String> {
    if source.len() > MAX_CATALOG {
        return Err("E_TASK_INPUT: loop.tasks.json exceeds 64 KiB".into());
    }
    let value =
        decode_strict_json(source.as_bytes()).map_err(|error| format!("E_TASK_SCHEMA: {error}"))?;
    if !value["tasks"].as_array().is_some_and(|tasks| {
        tasks.iter().all(|task| {
            task.is_object() && task.get("recipe").is_none_or(serde_json::Value::is_object)
        })
    }) {
        return Err("E_TASK_SCHEMA: expected a list of task objects".into());
    }
    let catalog: Catalog =
        serde_json::from_value(value).map_err(|error| format!("E_TASK_SCHEMA: {error}"))?;
    if catalog.version != 1 {
        return Err("E_TASK_SCHEMA: expected version 1".into());
    }
    let mut ids = BTreeSet::new();
    let mut discovered = Vec::new();
    for mut binding in catalog.tasks {
        for id in std::iter::once(&binding.id).chain(&binding.aliases) {
            if matches!(id.as_str(), "dev" | "run" | "build" | "inspect") || !ids.insert(id.clone())
            {
                return Err(format!(
                    "E_TASK_COLLISION: reserved or duplicate intent {id}"
                ));
            }
            if id.len() > 64
                || !id.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            {
                return Err("E_TASK_ID: invalid task name".into());
            }
        }
        if !binding.aliases.is_empty() && binding.recipe.is_none() || binding.aliases.len() > 16 {
            return Err("E_TASK_RECIPE: expected at most 16 aliases on a pinned recipe".into());
        }
        if let Some(recipe) = &binding.recipe {
            if binding.provider != DAG_CHECK {
                return Err("E_TASK_RECIPE: only offline checks accept a recipe".into());
            }
            recipe.validate()?;
        }
        match (binding.provider.as_str(), binding.profile.as_deref()) {
            (provider, None) if read_provider(provider) || provider == DAG_CHECK => {}
            (COMPONENT, Some(name)) if name.ends_with(".loop.toml") => {
                if !crate::workspace::is_profile_filename(name) {
                    return Err(format!(
                        "E_PROFILE_PATH: expected portable filename, got {name:?}"
                    ));
                }
            }
            _ => {
                return Err(format!(
                    "E_TASK_PROVIDER: unknown provider or invalid profile; only {COMPONENT} accepts a flat .loop.toml profile; no fallback"
                ));
            }
        }
        let aliases = std::mem::take(&mut binding.aliases);
        let primary = binding.id.clone();
        discovered.push(binding.clone());
        for id in aliases {
            discovered.push(DiscoveredBinding {
                id,
                alias_of: Some(primary.clone()),
                ..binding.clone()
            });
        }
    }
    Ok(discovered)
}

/// Wire fields correspond to loopkit:workspace-engine/preview-api@0.1.0.
/// Documents retain their exact UTF-8 bytes, including insignificant whitespace.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub selection: String,
    pub revision: String,
    pub catalog: String,
    pub catalog_revision: String,
    pub task: String,
    pub profiles: Vec<String>,
    pub graph: String,
    pub graph_revision: String,
}

impl Request {
    /// Use before lowering data into a guest, and again inside the guest.
    pub fn validate_size(&self) -> Result<(), Refusal> {
        if self.selection.len() > MAX_DOCUMENT
            || self.graph.len() > MAX_DOCUMENT
            || self.catalog.len() > MAX_CATALOG
            || self.task.len() > 64
            || self.profiles.len() > 128
            || self.profiles.iter().any(|id| id.len() > 64)
            || [&self.revision, &self.catalog_revision, &self.graph_revision]
                .iter()
                .any(|pin| pin.len() > 71)
        {
            return Err(Refusal::Limit);
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Receipt {
    pub plan: String,
    pub view: String,
    pub inputs: String,
    pub fingerprint: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Refusal {
    InvalidInput,
    StaleRevision,
    InvalidCatalog,
    MissingTask,
    WrongProvider,
    MissingCapability,
    InvalidGraph,
    Cycle,
    IncompleteSelection,
    Limit,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(
    tag = "tag",
    content = "val",
    rename_all = "kebab-case",
    deny_unknown_fields
)]
pub enum Reply {
    Planned(Receipt),
    Refused(Refusal),
}

/// The portable decision. The host's independent execution review still binds
/// the current filesystem, concrete tool pins, argument vector and approvals.
pub fn preview(query: &Request) -> Reply {
    match query.validate_size().and_then(|()| plan::plan(query)) {
        Ok(receipt)
            if receipt.plan.len()
                + receipt.view.len()
                + receipt.inputs.len()
                + receipt.fingerprint.len()
                <= MAX_RECEIPT =>
        {
            Reply::Planned(receipt)
        }
        Ok(_) => Reply::Refused(Refusal::Limit),
        Err(reason) => Reply::Refused(reason),
    }
}

#[test]
fn catalog_rejects_shadowing_and_duplicate_decoded_keys() {
    for invalid in [
        r#"{"version":1,"tasks":[],"t\u0061sks":[]}"#,
        r#"{"version":1,"tasks":[{"id":"dev","provider":"local:dag-check@1"}]}"#,
        r#"{"version":1,"tasks":[{"id":"x","provider":"p"},{"id":"x","provider":"q"}]}"#,
        r#"{"version":1,"tasks":[["x","local:manifest@1",null]]}"#,
        r#"{"version":1,"tasks":[{"id":"x","provider":"local:component@1","profile":"COM0.loop.toml"}]}"#,
        r#"{"version":1,"tasks":[{"id":"x","provider":"local:dag-check@1"},{"id":"y","provider":"unknown"}]}"#,
    ] {
        assert!(parse_catalog(invalid).is_err());
    }
}
