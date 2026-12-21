//! Static linking of pinned binary Components, not a runtime or a grant issuer.
//!
//! Each reachable node is instantiated once in the resulting Component. Reusing
//! a provider ID deliberately shares that instance; distinct IDs never share an
//! instance implicitly, even for identical bytes. A host must authorize the
//! *whole* plan (including possible delegation through a provider), supply only
//! the approved outer imports and own runtime budgets and disposal.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Context, Result, anyhow, ensure};
use sha2::{Digest, Sha256};
use wac_graph::{
    CompositionGraph, EncodeOptions, NodeId,
    types::{ItemKind, Package, SubtypeChecker},
};
use wasmparser::{
    Parser, Payload, Validator,
    component_types::{ComponentAnyTypeId, ComponentEntityType},
    names::{ComponentName, ComponentNameKind},
};

const HOST: &str = "$host";
const MAX_NODES: usize = 32;
const MAX_BINDINGS: usize = 256;
const MAX_NAME: usize = 512;
const MAX_NODE_BYTES: usize = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 64 * 1024 * 1024;
const MAX_OVERHEAD: usize = 4 * 1024 * 1024;

/// One explicit instance in a composition plan.
pub struct Node {
    /// Unique, nonempty plan-local identifier. `$host` is reserved.
    pub id: String,
    /// Lowercase hexadecimal SHA-256 of `bytes`, from the trusted plan.
    pub sha256: String,
    /// Binary Component, not a core Wasm module, text, path or URL.
    pub bytes: Vec<u8>,
    /// Exact `namespace:package/interface@version` → provider ID or `$host`.
    /// The caller must reject duplicate keys before constructing this map.
    pub bindings: BTreeMap<String, String>,
}

/// Produce a validated Component exporting only `root`'s exports. No code runs.
///
/// Every import must be a versioned interface with an explicit binding, including
/// incidental WASI. No semver substitution, implicit forwarding or disconnected
/// nodes are allowed. Outer ports can only reuse types from other outer ports
/// of the same node. Non-WASI outer ports have a single consumer. The limited
/// shared WASI 0.2 adapter ports are for **traps**, not ambient WASI access.
///
/// Fails closed on invalid pins, graph, types, resource wiring or boundary drift.
/// Limits: 32 nodes, 256 bindings, 32 MiB per node, 64 MiB aggregate, 4 MiB of
/// additional encoded output. These are artifact limits, not process isolation.
pub fn compose(root: &str, nodes: Vec<Node>) -> Result<Vec<u8>> {
    ensure!(nodes.len() <= MAX_NODES, "too many component nodes");
    ensure!(root.len() <= MAX_NAME, "root ID too long");
    let mut remaining = BTreeMap::new();
    let mut size = 0;
    let mut edges = 0;
    for node in nodes {
        let id = &node.id;
        ensure!(
            !id.trim().is_empty() && id.len() <= MAX_NAME && id != HOST,
            "invalid component ID"
        );
        ensure!(
            node.bytes.len() <= MAX_NODE_BYTES,
            "component {id} too large"
        );
        size += node.bytes.len();
        ensure!(size <= MAX_TOTAL_BYTES, "component graph too large");
        ensure!(
            node.bindings.len() <= MAX_BINDINGS - edges,
            "too many bindings"
        );
        edges += node.bindings.len();
        for (port, target) in &node.bindings {
            ensure!(
                port.len() <= MAX_NAME && target.len() <= MAX_NAME,
                "binding too long in {id}"
            );
        }
        ensure!(!remaining.contains_key(id), "duplicate node {id}");
        ensure!(
            node.sha256 == format!("{:x}", Sha256::digest(&node.bytes)),
            "SHA-256 mismatch for {id}"
        );
        remaining.insert(id.clone(), node);
    }

    // Consume nodes in provider-first order, independent of caller vector order.
    // No path expansion: a diamond has one shared provider, not two copies.
    let mut order = Vec::new();
    visit(root, &mut remaining, &mut BTreeSet::new(), &mut order)?;
    ensure!(remaining.is_empty(), "disconnected component nodes");

    // WAC uses assertions for some unsupported type/alias combinations. Keep
    // the entire temporary graph inside this boundary and discard it on unwind.
    let bytes = std::panic::catch_unwind(|| link(root, order, size))
        .map_err(|_| anyhow!("unsupported component composition"))??;
    Ok(bytes)
}

fn visit(
    id: &str,
    remaining: &mut BTreeMap<String, Node>,
    visiting: &mut BTreeSet<String>,
    order: &mut Vec<Node>,
) -> Result<()> {
    if order.iter().any(|node| node.id == id) {
        return Ok(());
    }
    ensure!(visiting.insert(id.to_owned()), "component cycle at {id}");
    let node = remaining
        .remove(id)
        .with_context(|| format!("unknown component node {id}"))?;
    for provider in node.bindings.values().filter(|s| *s != HOST) {
        visit(provider, remaining, visiting, order)?;
    }
    visiting.remove(id);
    order.push(node);
    Ok(())
}

fn link(root: &str, nodes: Vec<Node>, size: usize) -> Result<Vec<u8>> {
    let mut graph = CompositionGraph::new();
    let mut instances = BTreeMap::new();
    let mut hosts = BTreeMap::new();
    let mut exports = Vec::new();
    for (
        index,
        Node {
            id,
            bytes,
            mut bindings,
            ..
        },
    ) in nodes.into_iter().enumerate()
    {
        let boundary = inspect(&bytes).with_context(|| format!("invalid component {id}"))?;
        let package =
            Package::from_bytes(&format!("plan:node{index}"), None, bytes, graph.types_mut())
                .with_context(|| format!("unsupported component {id}"))?;
        let world = package.ty();
        let package = graph.register_package(package)?;
        let instance = graph.instantiate(package);
        // Preserve binary import order: later interfaces can refer to resources
        // defined in earlier ones. Never leave an argument for WAC to infer.
        let mut outer_interfaces = Vec::new();
        for name in boundary.imports {
            let provider = bindings
                .remove(&name)
                .with_context(|| format!("missing binding {id}: {name}"))?;
            let argument = if provider == HOST {
                let kind = graph.types()[world].imports[&name];
                let ItemKind::Instance(interface) = kind else {
                    anyhow::bail!("not a host interface: {name}");
                };
                // WAC follows `use` aliases while aggregating outer interfaces.
                // Do not pull a provider's private interface into that merge.
                ensure!(
                    graph.types()[interface]
                        .uses
                        .values()
                        .all(|used| outer_interfaces.contains(&used.interface)),
                    "host port {name} depends on a non-host interface"
                );
                outer_interfaces.push(interface);
                host_port(&mut graph, &mut hosts, &name, kind)?
            } else {
                graph
                    .alias_instance_export(instances[&provider], &name)
                    .with_context(|| format!("{provider} must export exactly {name} for {id}"))?
            };
            graph
                .set_instantiation_argument(instance, &name, argument)
                .with_context(|| format!("incompatible binding {id}: {name} from {provider}"))?;
        }
        if let Some(name) = bindings.keys().next() {
            anyhow::bail!("unused binding {id}: {name}");
        }
        if id == root {
            exports = boundary.exports;
            for name in &exports {
                let alias = graph.alias_instance_export(instance, name)?;
                graph.export(alias, name)?;
            }
        }
        instances.insert(id, instance);
    }
    // Validate below with the runtime's parser, not WAC's all-proposals mode.
    let bytes = graph.encode(EncodeOptions {
        validate: false,
        ..Default::default()
    })?;
    ensure!(
        bytes.len() <= size + MAX_OVERHEAD,
        "composed component grew too large"
    );
    let actual = inspect(&bytes).context("invalid composed component or resource wiring")?;
    let expected: BTreeSet<_> = hosts.into_values().map(|(name, _)| name).collect();
    ensure!(
        actual.imports.into_iter().collect::<BTreeSet<_>>() == expected,
        "outer imports changed during composition"
    );
    ensure!(
        actual.exports == exports,
        "root exports changed during composition"
    );
    Ok(bytes)
}

fn host_port(
    graph: &mut CompositionGraph,
    hosts: &mut BTreeMap<String, (String, NodeId)>,
    name: &str,
    kind: ItemKind,
) -> Result<NodeId> {
    let (port, version) = name.rsplit_once('@').context("missing interface version")?;
    if let Some((previous, node)) = hosts.get(port) {
        // WAC's type aggregator can otherwise coalesce compatible versions and
        // union their methods. Bind one exact trap shape, never a union.
        ensure!(
            previous == name,
            "conflicting host versions: {previous} and {name}"
        );
        ensure!(
            version
                .strip_prefix("0.2.")
                .is_some_and(|patch| patch.parse::<u64>().is_ok())
                && matches!(
                    port,
                    "wasi:io/error"
                        | "wasi:io/poll"
                        | "wasi:io/streams"
                        | "wasi:clocks/monotonic-clock"
                        | "wasi:cli/stdin"
                        | "wasi:cli/stdout"
                        | "wasi:cli/stderr"
                        | "wasi:cli/environment"
                        | "wasi:cli/exit"
                        | "wasi:cli/terminal-input"
                        | "wasi:cli/terminal-output"
                        | "wasi:cli/terminal-stdin"
                        | "wasi:cli/terminal-stdout"
                        | "wasi:cli/terminal-stderr"
                ),
            "shared host port {name}"
        );
        // set_instantiation_argument checks the other direction.
        SubtypeChecker::new(&mut Default::default())
            .is_subtype(kind, graph.types(), graph[*node].item_kind(), graph.types())
            .with_context(|| format!("conflicting WASI trap shape {name}"))?;
        return Ok(*node);
    }
    let node = graph.import(name, kind)?;
    hosts.insert(port.to_owned(), (name.to_owned(), node));
    Ok(node)
}

struct Boundary {
    imports: Vec<String>,
    exports: Vec<String>,
}

// Check the binary envelope independently of WAC. Accept WIT interfaces, not
// higher-order components, module imports or alternate identity annotations.
fn inspect(bytes: &[u8]) -> Result<Boundary> {
    ensure!(Parser::is_component(bytes), "expected binary Component");
    let mut imports = Vec::new();
    let mut exports = Vec::new();
    let mut depth = 0;
    for payload in Parser::new(0).parse_all(bytes) {
        match payload? {
            Payload::Version { .. } => {
                depth += 1;
                ensure!(depth <= 32, "component nesting too deep");
            }
            Payload::End(_) => depth -= 1,
            Payload::ComponentImportSection(section) if depth == 1 => {
                for import in section {
                    let name = import?.name.name;
                    ensure!(
                        imports.len() < MAX_BINDINGS && name.len() <= MAX_NAME,
                        "component import limit"
                    );
                    ensure!(
                        matches!(ComponentName::new(name, 0)?.kind(), ComponentNameKind::Interface(i) if i.version(None)?.is_some()),
                        "expected versioned interface import: {name}"
                    );
                    imports.push(name.to_owned());
                }
            }
            Payload::ComponentExportSection(section) if depth == 1 => {
                for export in section {
                    let name = export?.name.name;
                    ensure!(
                        exports.len() < MAX_BINDINGS && name.len() <= MAX_NAME,
                        "component export limit"
                    );
                    exports.push(name.to_owned());
                }
            }
            _ => {}
        }
    }
    let types = Validator::new().validate_all(bytes)?;
    let member = |ty| {
        matches!(
            ty,
            ComponentEntityType::Func(_)
                | ComponentEntityType::Type {
                    referenced: ComponentAnyTypeId::Resource(_) | ComponentAnyTypeId::Defined(_),
                    ..
                }
        )
    };
    let mut budget = 4096;
    for (names, importing) in [(&imports, true), (&exports, false)] {
        for name in names {
            let item = if importing {
                types.component_item_for_import(name)
            } else {
                types.component_item_for_export(name)
            }
            .context("unknown component port")?;
            ensure!(
                item.implements.is_none()
                    && item.external_id.is_none()
                    && item.version_suffix.is_none(),
                "alternate port identity: {name}"
            );
            if let ComponentEntityType::Instance(id) = item.ty {
                let members = &types[id].exports;
                ensure!(members.len() <= budget, "interface member limit");
                budget -= members.len();
                ensure!(
                    members
                        .iter()
                        .all(|(n, m)| n.len() <= MAX_NAME && member(m.ty)),
                    "unsupported interface member in {name}"
                );
            } else {
                ensure!(
                    !importing && member(item.ty),
                    "unsupported component port {name}"
                );
            }
        }
    }
    Ok(Boundary { imports, exports })
}

#[cfg(test)]
mod tests;
