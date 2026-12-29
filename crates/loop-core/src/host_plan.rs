//! Pure HK1 canonical JSON encoding and deterministic host-plan resolution.
//!
//! Mirrors `@loop-kit/host`'s `canonicalHostJson` and `resolveHostPlan` without
//! filesystem, module loading, or Bun dependencies (`wasm32`-clean).

pub mod bindings;
pub mod native;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

const MAX_DATA_NODES: usize = 100_000;
const MAX_DATA_DEPTH: usize = 64;

/// Coded HK1 plan resolution error matching `@loop-kit/host`'s `HostPlanError`.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("{code}: {message}")]
pub struct HostPlanError {
    pub code: &'static str,
    pub message: String,
}

impl HostPlanError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// Encode bounded finite JSON with lexicographically sorted object keys and no
/// whitespace, matching `@loop-kit/host`'s `canonicalHostJson`.
pub fn canonical_host_json(value: &Value) -> Result<String, HostPlanError> {
    let mut nodes = 0usize;
    let mut out = String::new();
    write_canonical(value, 0, &mut nodes, &mut out)?;
    Ok(out)
}

fn write_canonical(
    value: &Value,
    depth: usize,
    nodes: &mut usize,
    out: &mut String,
) -> Result<(), HostPlanError> {
    *nodes += 1;
    if *nodes > MAX_DATA_NODES || depth > MAX_DATA_DEPTH {
        return Err(HostPlanError::new(
            "E_DATA_BUDGET",
            "Data exceeds HK1 depth/node budget",
        ));
    }
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&n.to_string()),
        Value::String(s) => out.push_str(&serde_json::to_string(s).expect("encode string")),
        Value::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical(item, depth + 1, nodes, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&str> = map.keys().map(String::as_str).collect();
            keys.sort_unstable();
            out.push('{');
            for (idx, key) in keys.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).expect("encode key"));
                out.push(':');
                write_canonical(&map[*key], depth + 1, nodes, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VersionedId {
    pub id: String,
    pub version: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModuleRef {
    pub specifier: String,
    pub export: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResolvedModuleRef {
    pub specifier: String,
    pub export: String,
    pub sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeHostProfile {
    pub key: String,
    pub realm: String,
    pub profile: VersionedId,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum RegistrationKey {
    Provider {
        host: String,
        id: String,
        version: String,
        #[serde(rename = "serviceId", skip_serializing_if = "Option::is_none")]
        service_id: Option<String>,
    },
    Renderer {
        host: String,
        id: String,
        version: String,
        #[serde(rename = "surfaceProfile")]
        surface_profile: VersionedId,
    },
    Hook {
        host: String,
        id: String,
        version: String,
        phase: String,
    },
}

impl RegistrationKey {
    fn host(&self) -> &str {
        match self {
            Self::Provider { host, .. } | Self::Renderer { host, .. } | Self::Hook { host, .. } => {
                host
            }
        }
    }

    fn id_version(&self) -> (&str, &str) {
        match self {
            Self::Provider { id, version, .. }
            | Self::Renderer { id, version, .. }
            | Self::Hook { id, version, .. } => (id, version),
        }
    }

    fn conflict_key(&self) -> Result<String, HostPlanError> {
        let value = match self {
            Self::Provider {
                host,
                id,
                service_id,
                ..
            } => serde_json::json!([host, "provider", id, service_id]),
            Self::Renderer {
                host,
                id,
                version,
                surface_profile,
            } => serde_json::json!([host, "renderer", id, version, surface_profile]),
            Self::Hook {
                host, id, phase, ..
            } => serde_json::json!([host, "hook", id, phase]),
        };
        canonical_host_json(&value)
    }

    fn canonical(&self) -> Result<String, HostPlanError> {
        let val = serde_json::to_value(self).expect("serialize registration key");
        canonical_host_json(&val)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeContribution {
    pub key: String,
    pub host: String,
    pub requires: Vec<RegistrationKey>,
    pub provides: Vec<RegistrationKey>,
    pub entry: ModuleRef,
    pub options: Value,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InertPlugin {
    pub api_version: u32,
    pub identity: VersionedId,
    pub key: String,
    pub targets: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<Vec<String>>,
    pub runtime: Vec<RuntimeContribution>,
    pub hooks: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InertKit {
    pub api_version: u32,
    pub identity: VersionedId,
    pub kind: String,
    pub profile: VersionedId,
    pub options: Value,
    pub hosts: Vec<RuntimeHostProfile>,
    pub coordinator: ModuleRef,
    pub plugins: Vec<InertPlugin>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InertTarget {
    pub id: String,
    pub kit: InertKit,
    pub application: ModuleRef,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugins: Option<Vec<InertPlugin>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfigSource {
    pub manifest: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InertConfig {
    pub schema_version: u32,
    pub source: ConfigSource,
    pub targets: Vec<InertTarget>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LockDigest {
    pub path: String,
    pub sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolchainPin {
    pub id: String,
    pub version: String,
    pub sha256: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolutionInputs {
    #[serde(default)]
    pub target: Option<String>,
    pub modules: Vec<ResolvedModuleRef>,
    pub source_snapshot_digest: String,
    pub config_digest: String,
    pub lock_digests: Vec<LockDigest>,
    pub toolchain: Vec<ToolchainPin>,
    pub provenance: Value,
    #[serde(default)]
    pub build_recipes: Option<Vec<String>>,
    #[serde(default)]
    pub descriptors: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResolvedContribution {
    pub key: String,
    pub host: String,
    pub requires: Vec<RegistrationKey>,
    pub provides: Vec<RegistrationKey>,
    pub entry: ResolvedModuleRef,
    pub options: Value,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResolvedPlugin {
    pub key: String,
    pub identity: VersionedId,
    pub hooks: Vec<String>,
    pub contributions: Vec<ResolvedContribution>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DependencyEdge {
    pub from: String,
    pub to: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedInputs {
    pub source_snapshot_digest: String,
    pub config_digest: String,
    pub lock_digests: Vec<LockDigest>,
    pub modules: Vec<ResolvedModuleRef>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedHostPlan {
    pub schema_version: u32,
    pub protocol_version: u32,
    pub plan_id: String,
    pub features: Vec<String>,
    pub target_id: String,
    pub kind: String,
    pub kit: VersionedId,
    pub profile: VersionedId,
    pub coordinator: ResolvedModuleRef,
    pub kit_options: Value,
    pub hosts: Vec<RuntimeHostProfile>,
    pub toolchain: Vec<ToolchainPin>,
    pub inputs: ResolvedInputs,
    pub plugins: Vec<ResolvedPlugin>,
    pub application: ResolvedModuleRef,
    pub dependency_edges: Vec<DependencyEdge>,
    pub build_recipes: Vec<String>,
    pub descriptors: Value,
    pub cache: String,
    pub provenance: Value,
}

fn validate_local_key(v: &str) -> Result<(), HostPlanError> {
    let mut bytes = v.bytes();
    let Some(first) = bytes.next() else {
        return Err(HostPlanError::new("E_ID", format!("Invalid local key {v}")));
    };
    if v.len() > 64
        || !first.is_ascii_lowercase()
        || !bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-'))
    {
        return Err(HostPlanError::new("E_ID", format!("Invalid local key {v}")));
    }
    Ok(())
}

fn validate_versioned_id(v: &VersionedId) -> Result<(), HostPlanError> {
    let Some((ns, rest)) = v.id.split_once(':') else {
        return Err(HostPlanError::new(
            "E_VERSION",
            "Expected namespaced identity and exact semver",
        ));
    };
    let ns_ok = !ns.is_empty()
        && ns.as_bytes()[0].is_ascii_lowercase()
        && ns
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-'));
    let rest_ok = !rest.is_empty()
        && rest.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'/' | b'-')
        });
    if !ns_ok || !rest_ok || !is_valid_semver(&v.version) {
        return Err(HostPlanError::new(
            "E_VERSION",
            "Expected namespaced identity and exact semver",
        ));
    }
    Ok(())
}

fn is_valid_semver(version: &str) -> bool {
    let core = version.split(['-', '+']).next().unwrap_or("");
    let parts: Vec<&str> = core.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

fn validate_module_ref(m: &ModuleRef) -> Result<(), HostPlanError> {
    if m.specifier.is_empty() || m.export.is_empty() {
        return Err(HostPlanError::new("E_SCHEMA", "Expected nonempty string"));
    }
    if m.specifier.contains("..") || m.specifier.contains('\\') {
        return Err(HostPlanError::new("E_MODULE", "Module traversal forbidden"));
    }
    let is_local = m.specifier.starts_with("./");
    let is_pkg = if let Some(rest) = m.specifier.strip_prefix('@') {
        rest.split_once('/').is_some_and(|(scope, name)| {
            !scope.is_empty()
                && !name.is_empty()
                && !name.contains('/')
                && scope
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                && name
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
    } else {
        !m.specifier.contains('/')
            && m.specifier
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    if !is_local && !is_pkg {
        return Err(HostPlanError::new(
            "E_MODULE",
            format!(
                "Use local relative module or installed public root: {}",
                m.specifier
            ),
        ));
    }
    Ok(())
}

fn is_hex64(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Check an inert declaration before resolving any executable module pins.
pub fn validate_config(config: &InertConfig) -> Result<(), HostPlanError> {
    if config.schema_version != 1 {
        return Err(HostPlanError::new("E_SCHEMA_VERSION", "Expected schema 1"));
    }
    if config.source.manifest.is_empty() {
        return Err(HostPlanError::new("E_SCHEMA", "Expected nonempty string"));
    }
    if config.targets.is_empty() {
        return Err(HostPlanError::new("E_TARGET", "No targets"));
    }
    let mut target_ids = BTreeSet::new();
    for t in &config.targets {
        validate_local_key(&t.id)?;
        if !target_ids.insert(t.id.as_str()) {
            return Err(HostPlanError::new("E_DUPLICATE", &t.id));
        }
        validate_module_ref(&t.application)?;
        let k = &t.kit;
        if k.api_version != 1 || !matches!(k.kind.as_str(), "browser" | "desktop" | "headless") {
            return Err(HostPlanError::new(
                "E_COMPATIBILITY",
                "Unsupported kit API/kind",
            ));
        }
        validate_versioned_id(&k.identity)?;
        validate_versioned_id(&k.profile)?;
        validate_module_ref(&k.coordinator)?;
        let mut hosts = BTreeSet::new();
        for h in &k.hosts {
            validate_local_key(&h.key)?;
            if !hosts.insert(h.key.as_str()) {
                return Err(HostPlanError::new("E_DUPLICATE", &h.key));
            }
            if !matches!(
                h.realm.as_str(),
                "application" | "coordinator" | "guest-worker"
            ) {
                return Err(HostPlanError::new("E_HOST", "Unknown realm"));
            }
            validate_versioned_id(&h.profile)?;
        }
        let mut plugin_keys = BTreeSet::new();
        let all_plugins = k
            .plugins
            .iter()
            .chain(t.plugins.as_deref().unwrap_or(&[]).iter());
        for p in all_plugins {
            if p.api_version != 1 || !p.targets.iter().any(|tk| tk == &k.kind) {
                return Err(HostPlanError::new(
                    "E_COMPATIBILITY",
                    format!("Plugin {} incompatible", p.key),
                ));
            }
            validate_local_key(&p.key)?;
            validate_versioned_id(&p.identity)?;
            if !plugin_keys.insert(p.key.as_str()) {
                return Err(HostPlanError::new("E_DUPLICATE", &p.key));
            }
            if !p
                .hooks
                .iter()
                .all(|h| matches!(h.as_str(), "prepare" | "ready" | "quiesce"))
            {
                return Err(HostPlanError::new("E_SCHEMA", "Unknown hook"));
            }
            let mut contrib_keys = BTreeSet::new();
            for r in &p.runtime {
                validate_local_key(&r.key)?;
                if !contrib_keys.insert(r.key.as_str()) {
                    return Err(HostPlanError::new("E_DUPLICATE", &r.key));
                }
                if !hosts.contains(r.host.as_str()) {
                    return Err(HostPlanError::new("E_HOST", &r.host));
                }
                validate_module_ref(&r.entry)?;
                for reg in r.requires.iter().chain(r.provides.iter()) {
                    let (id, version) = reg.id_version();
                    if id.is_empty() || version.is_empty() {
                        return Err(HostPlanError::new("E_SCHEMA", "Expected nonempty string"));
                    }
                    if reg.host() != r.host {
                        return Err(HostPlanError::new("E_HOST", "Registration host mismatch"));
                    }
                    match reg {
                        RegistrationKey::Provider {
                            service_id: Some(s),
                            ..
                        } if s.is_empty() => {
                            return Err(HostPlanError::new("E_SCHEMA", "Expected nonempty string"));
                        }
                        RegistrationKey::Renderer {
                            surface_profile, ..
                        } => validate_versioned_id(surface_profile)?,
                        RegistrationKey::Hook { phase, .. }
                            if !matches!(phase.as_str(), "prepare" | "ready" | "quiesce") =>
                        {
                            return Err(HostPlanError::new("E_SCHEMA", "Unknown hook phase"));
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    Ok(())
}

fn stable_toposort(
    keys: &[String],
    edges: &[(String, String)],
) -> Result<Vec<String>, HostPlanError> {
    // First detect cycles with DFS matching TS `order()`
    let mut visiting = BTreeSet::new();
    let mut done = BTreeSet::new();
    fn visit(
        k: &str,
        path: &mut Vec<String>,
        edges: &[(String, String)],
        visiting: &mut BTreeSet<String>,
        done: &mut BTreeSet<String>,
    ) -> Result<(), HostPlanError> {
        if visiting.contains(k) {
            path.push(k.to_owned());
            return Err(HostPlanError::new("E_DEPENDENCY_CYCLE", path.join(" -> ")));
        }
        if done.contains(k) {
            return Ok(());
        }
        visiting.insert(k.to_owned());
        path.push(k.to_owned());
        for (from, to) in edges {
            if to == k {
                visit(from, path, edges, visiting, done)?;
            }
        }
        path.pop();
        visiting.remove(k);
        done.insert(k.to_owned());
        Ok(())
    }
    for k in keys {
        visit(k, &mut Vec::new(), edges, &mut visiting, &mut done)?;
    }

    // Stable Kahn-style selection preserving original declaration order
    let mut result = Vec::with_capacity(keys.len());
    while result.len() < keys.len() {
        let next = keys.iter().find(|k| {
            !result.contains(*k)
                && edges
                    .iter()
                    .filter(|(_, to)| to == *k)
                    .all(|(from, _)| result.contains(from))
        });
        let Some(next) = next else {
            return Err(HostPlanError::new("E_DEPENDENCY_CYCLE", "Cycle"));
        };
        result.push(next.clone());
    }
    Ok(result)
}

/// Resolve an inert HK1 host configuration with pinned module inputs into a
/// deterministic [`ResolvedHostPlan`] with canonical SHA-256 `planId`.
pub fn resolve_host_plan(
    config: &InertConfig,
    inputs: &ResolutionInputs,
) -> Result<ResolvedHostPlan, HostPlanError> {
    validate_config(config)?;
    let target = match &inputs.target {
        Some(id) => config
            .targets
            .iter()
            .find(|t| &t.id == id)
            .ok_or_else(|| HostPlanError::new("E_TARGET", "Unknown target"))?,
        None if config.targets.len() == 1 => &config.targets[0],
        None => {
            let names: Vec<&str> = config.targets.iter().map(|t| t.id.as_str()).collect();
            return Err(HostPlanError::new(
                "E_TARGET_REQUIRED",
                format!("Choose: {}", names.join(", ")),
            ));
        }
    };

    let plugins: Vec<&InertPlugin> = target
        .kit
        .plugins
        .iter()
        .chain(target.plugins.as_deref().unwrap_or(&[]).iter())
        .collect();

    struct Node<'a> {
        key: String,
        plugin_key: &'a str,
        contrib: &'a RuntimeContribution,
    }
    let mut nodes = Vec::new();
    for p in &plugins {
        for r in &p.runtime {
            nodes.push(Node {
                key: format!("{}/{}", p.key, r.key),
                plugin_key: &p.key,
                contrib: r,
            });
        }
    }

    let mut edges: Vec<(String, String)> = Vec::new();
    let mut add_edge = |from: String, to: String| {
        if !edges.iter().any(|(f, t)| f == &from && t == &to) {
            edges.push((from, to));
        }
    };

    let mut owners: BTreeMap<String, usize> = BTreeMap::new();
    for (idx, node) in nodes.iter().enumerate() {
        for reg in &node.contrib.provides {
            let cid = reg.conflict_key()?;
            if let Some(&prev_idx) = owners.get(&cid) {
                return Err(HostPlanError::new(
                    "E_REGISTRATION_CONFLICT",
                    format!("{} conflicts with {}", node.key, nodes[prev_idx].key),
                ));
            }
            owners.insert(cid, idx);
        }
    }

    let mut phase_edges: Vec<(String, String)> = Vec::new();
    for p in &plugins {
        for (refs, is_before) in [
            (p.before.as_deref().unwrap_or(&[]), true),
            (p.after.as_deref().unwrap_or(&[]), false),
        ] {
            for r in refs {
                if !plugins.iter().any(|x| &x.key == r) {
                    return Err(HostPlanError::new("E_ORDER_REFERENCE", r));
                }
                let (from, to) = if is_before {
                    (p.key.clone(), r.clone())
                } else {
                    (r.clone(), p.key.clone())
                };
                phase_edges.push((from.clone(), to.clone()));
                for a in nodes.iter().filter(|n| n.plugin_key == from) {
                    for b in nodes.iter().filter(|n| n.plugin_key == to) {
                        add_edge(a.key.clone(), b.key.clone());
                    }
                }
            }
        }
    }

    for node in &nodes {
        for req in &node.contrib.requires {
            let cid = req.conflict_key()?;
            let req_canon = req.canonical()?;
            let owner_idx = owners.get(&cid).copied();
            let matched = owner_idx.filter(|&idx| {
                nodes[idx]
                    .contrib
                    .provides
                    .iter()
                    .any(|p| p.canonical().ok().as_deref() == Some(req_canon.as_str()))
            });
            let Some(owner_idx) = matched else {
                let (id, version) = req.id_version();
                return Err(HostPlanError::new(
                    "E_REQUIREMENT",
                    format!("{}: missing exact {id}@{version}", node.key),
                ));
            };
            add_edge(nodes[owner_idx].key.clone(), node.key.clone());
            if nodes[owner_idx].plugin_key != node.plugin_key {
                phase_edges.push((
                    nodes[owner_idx].plugin_key.to_owned(),
                    node.plugin_key.to_owned(),
                ));
            }
        }
    }

    let plugin_keys: Vec<String> = plugins.iter().map(|p| p.key.clone()).collect();
    let node_keys: Vec<String> = nodes.iter().map(|n| n.key.clone()).collect();
    let plugin_order = stable_toposort(&plugin_keys, &phase_edges)?;
    let runtime_order = stable_toposort(&node_keys, &edges)?;

    let pin = |m: &ModuleRef| -> Result<ResolvedModuleRef, HostPlanError> {
        let found = inputs
            .modules
            .iter()
            .find(|x| x.specifier == m.specifier && x.export == m.export);
        let Some(found) = found else {
            return Err(HostPlanError::new("E_MODULE_PIN", &m.specifier));
        };
        if !is_hex64(&found.sha256) || m.sha256.as_deref().is_some_and(|s| s != found.sha256) {
            return Err(HostPlanError::new("E_MODULE_PIN", &m.specifier));
        }
        Ok(found.clone())
    };

    let mut resolved_plugins = Vec::with_capacity(plugin_order.len());
    for pkey in &plugin_order {
        let p = plugins.iter().find(|p| &p.key == pkey).expect("plugin");
        let prefix = format!("{}/", p.key);
        let mut contributions = Vec::new();
        for nkey in runtime_order.iter().filter(|k| k.starts_with(&prefix)) {
            let n = nodes.iter().find(|n| &n.key == nkey).expect("node");
            contributions.push(ResolvedContribution {
                key: n.key.clone(),
                host: n.contrib.host.clone(),
                requires: n.contrib.requires.clone(),
                provides: n.contrib.provides.clone(),
                entry: pin(&n.contrib.entry)?,
                options: n.contrib.options.clone(),
            });
        }
        resolved_plugins.push(ResolvedPlugin {
            key: p.key.clone(),
            identity: p.identity.clone(),
            hooks: p.hooks.clone(),
            contributions,
        });
    }

    let mut plan = ResolvedHostPlan {
        schema_version: 1,
        protocol_version: 1,
        plan_id: String::new(),
        features: Vec::new(),
        target_id: target.id.clone(),
        kind: target.kit.kind.clone(),
        kit: target.kit.identity.clone(),
        profile: target.kit.profile.clone(),
        coordinator: pin(&target.kit.coordinator)?,
        kit_options: target.kit.options.clone(),
        hosts: target.kit.hosts.clone(),
        toolchain: inputs.toolchain.clone(),
        inputs: ResolvedInputs {
            source_snapshot_digest: inputs.source_snapshot_digest.clone(),
            config_digest: inputs.config_digest.clone(),
            lock_digests: inputs.lock_digests.clone(),
            modules: inputs.modules.clone(),
        },
        plugins: resolved_plugins,
        application: pin(&target.application)?,
        dependency_edges: edges
            .into_iter()
            .map(|(from, to)| DependencyEdge { from, to })
            .collect(),
        build_recipes: inputs.build_recipes.clone().unwrap_or_default(),
        descriptors: inputs
            .descriptors
            .clone()
            .unwrap_or_else(|| Value::Object(serde_json::Map::new())),
        cache: "disabled".into(),
        provenance: inputs.provenance.clone(),
    };

    // Projection excludes `planId` and `provenance`
    let mut projection = serde_json::to_value(&plan).expect("serialize plan");
    if let Some(obj) = projection.as_object_mut() {
        obj.remove("planId");
        obj.remove("provenance");
    }
    let canonical = canonical_host_json(&projection)?;
    plan.plan_id = format!("{:x}", Sha256::digest(canonical.as_bytes()));
    Ok(plan)
}

/// Validate a serialized HK1 `ResolvedHostPlan` (schema, identities, module
/// digests, and content-addressed `planId`) without executing any config or
/// spawning Bun.
pub fn verify_resolved_host_plan(value: &Value) -> Result<ResolvedHostPlan, HostPlanError> {
    let invalid = || HostPlanError::new("E_PLAN_SCHEMA", "invalid inert HK1 plan");
    let plan: ResolvedHostPlan = serde_json::from_value(value.clone()).map_err(|_| invalid())?;
    if plan.schema_version != 1
        || plan.protocol_version != 1
        || plan.cache != "disabled"
        || !matches!(plan.kind.as_str(), "browser" | "desktop" | "headless")
        || !is_hex64(&plan.plan_id)
        || plan.target_id.is_empty()
    {
        return Err(invalid());
    }
    validate_versioned_id(&plan.kit).map_err(|_| invalid())?;
    validate_versioned_id(&plan.profile).map_err(|_| invalid())?;
    let valid_module = |m: &ResolvedModuleRef| {
        !m.specifier.is_empty() && !m.export.is_empty() && is_hex64(&m.sha256)
    };
    if !valid_module(&plan.coordinator) || !valid_module(&plan.application) {
        return Err(invalid());
    }
    for host in &plan.hosts {
        if host.key.is_empty()
            || !matches!(
                host.realm.as_str(),
                "application" | "coordinator" | "guest-worker"
            )
        {
            return Err(invalid());
        }
        validate_versioned_id(&host.profile).map_err(|_| invalid())?;
    }
    if !is_hex64(&plan.inputs.config_digest)
        || !crate::workspace::is_valid_digest(&plan.inputs.source_snapshot_digest)
        || !plan.inputs.modules.iter().all(valid_module)
    {
        return Err(invalid());
    }
    for plugin in &plan.plugins {
        if plugin.key.is_empty() {
            return Err(invalid());
        }
        validate_versioned_id(&plugin.identity).map_err(|_| invalid())?;
        for hook in &plugin.hooks {
            if !matches!(hook.as_str(), "prepare" | "ready" | "quiesce") {
                return Err(invalid());
            }
        }
        for contrib in &plugin.contributions {
            if contrib.key.is_empty() || contrib.host.is_empty() || !valid_module(&contrib.entry) {
                return Err(invalid());
            }
        }
    }
    let mut projection = value.as_object().ok_or_else(invalid)?.clone();
    projection.remove("planId");
    projection.remove("provenance");
    let canonical = canonical_host_json(&Value::Object(projection))?;
    let actual = format!("{:x}", Sha256::digest(canonical.as_bytes()));
    if plan.plan_id != actual {
        return Err(HostPlanError::new(
            "E_PLAN_DIGEST",
            "stored plan content differs from planId",
        ));
    }
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn verify_resolved_host_plan_accepts_resolved_plan_and_rejects_tampering() {
        let digest = "a".repeat(64);
        let config: InertConfig = serde_json::from_value(json!({
            "schemaVersion": 1,
            "source": { "manifest": "./loop.package.json" },
            "targets": [{
                "id": "service",
                "kit": {
                    "apiVersion": 1,
                    "identity": { "id": "loop:kit/headless", "version": "0.1.0" },
                    "kind": "headless",
                    "profile": { "id": "loop:profile/headless-ts", "version": "0.1.0" },
                    "options": {},
                    "hosts": [{
                        "key": "application",
                        "realm": "application",
                        "profile": { "id": "loop:profile/headless-ts", "version": "0.1.0" }
                    }],
                    "coordinator": { "specifier": "@loop-kit/host", "export": "bootstrapHeadless" },
                    "plugins": []
                },
                "application": { "specifier": "./src/app.ts", "export": "start" }
            }]
        }))
        .unwrap();
        let inputs = ResolutionInputs {
            target: Some("service".into()),
            modules: vec![
                ResolvedModuleRef {
                    specifier: "@loop-kit/host".into(),
                    export: "bootstrapHeadless".into(),
                    sha256: digest.clone(),
                },
                ResolvedModuleRef {
                    specifier: "./src/app.ts".into(),
                    export: "start".into(),
                    sha256: digest.clone(),
                },
            ],
            source_snapshot_digest: format!("sha256:{digest}"),
            config_digest: digest,
            lock_digests: vec![],
            toolchain: vec![],
            provenance: json!({"executedConfig": false}),
            build_recipes: None,
            descriptors: None,
        };
        let plan = resolve_host_plan(&config, &inputs).unwrap();
        let mut value = serde_json::to_value(&plan).unwrap();
        assert_eq!(verify_resolved_host_plan(&value).unwrap(), plan);

        value["targetId"] = json!("tampered");
        assert_eq!(
            verify_resolved_host_plan(&value).unwrap_err().code,
            "E_PLAN_DIGEST"
        );

        value["extraField"] = json!(true);
        assert_eq!(
            verify_resolved_host_plan(&value).unwrap_err().code,
            "E_PLAN_SCHEMA"
        );
    }
}
