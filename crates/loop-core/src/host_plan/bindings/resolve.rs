//! Resolve only inert, observed offers. No host callbacks or provider execution.
use super::super::{HostPlanError, RegistrationKey, ResolvedContribution, ResolvedHostPlan};
use super::{Grant, Lock, Pin, Provider, ProviderKind, Request, Resolution, Slot, SlotKind};
use std::collections::{BTreeMap, BTreeSet};

const MAX_DEPTH: usize = 32;
const MAX_FANOUT: usize = 64;

struct Graph<'a> {
    target: &'a ResolvedHostPlan,
    root: &'a str,
    providers: BTreeMap<&'a str, &'a Provider>,
    slots: BTreeMap<(&'a str, &'a str), &'a Slot>,
    approved: BTreeSet<&'a Grant>,
}

#[derive(Default)]
struct Walk<'a> {
    path: Vec<&'a str>,
    // Cache height as well as completion. A later, longer path into a shared
    // subtree must still satisfy the depth bound.
    heights: BTreeMap<&'a str, usize>,
    order: Vec<String>,
    locks: Vec<Lock>,
    grants: Vec<Grant>,
}

pub(super) fn resolve(
    req: &Request,
    target: &ResolvedHostPlan,
) -> Result<Resolution, HostPlanError> {
    let graph = Graph::new(req, target)?;
    let root = graph
        .providers
        .get(req.root.as_str())
        .ok_or_else(|| HostPlanError::new("E_BINDING_ROOT", "Missing application provider"))?;
    if root.artifact.strip_prefix("sha256:") != Some(target.application.sha256.as_str()) {
        return Err(HostPlanError::new(
            "E_BINDING_ROOT",
            "Application artifact differs from target",
        ));
    }
    if !graph.compatible(root) {
        return Err(HostPlanError::new(
            "E_BINDING_TARGET",
            "Incompatible application target",
        ));
    }
    let mut walk = Walk::default();
    graph.visit(root, &mut walk)?;
    if let Some(slot) = req
        .slots
        .iter()
        .find(|s| !walk.heights.contains_key(s.importer.as_str()))
    {
        return Err(HostPlanError::new(
            "E_BINDING_UNREACHABLE",
            format!("Unreachable importer {}", slot.importer),
        ));
    }
    walk.locks
        .sort_by(|a, b| (&a.importer, &a.slot).cmp(&(&b.importer, &b.slot)));
    walk.grants.sort();
    Ok(Resolution {
        order: walk.order,
        locks: walk.locks,
        grants: walk.grants,
    })
}

impl<'a> Graph<'a> {
    fn new(req: &'a Request, target: &'a ResolvedHostPlan) -> Result<Self, HostPlanError> {
        let mut providers = BTreeMap::new();
        for provider in &req.providers {
            if providers.insert(provider.key.as_str(), provider).is_some() {
                return Err(HostPlanError::new(
                    "E_BINDING_DUPLICATE",
                    "Duplicate provider key",
                ));
            }
            if (provider.kind == ProviderKind::Application) != (provider.key == req.root) {
                return Err(HostPlanError::new(
                    "E_BINDING_ROOT",
                    "Only the root must be an application",
                ));
            }
        }
        let mut observed = BTreeSet::new();
        for obs in &req.observed {
            if !observed.insert(obs.key.as_str()) {
                return Err(HostPlanError::new(
                    "E_BINDING_DUPLICATE",
                    "Duplicate observation",
                ));
            }
            let same_set = |a: &[String], b: &[String]| {
                a.iter().collect::<BTreeSet<_>>() == b.iter().collect::<BTreeSet<_>>()
            };
            if !providers.get(obs.key.as_str()).is_some_and(|p| {
                p.artifact == obs.artifact
                    && same_set(&p.imports, &obs.imports)
                    && same_set(&p.exports, &obs.exports)
            }) {
                return Err(HostPlanError::new(
                    "E_BINDING_OBSERVATION",
                    format!("Artifact or interface drift for {}", obs.key),
                ));
            }
        }
        if observed.len() != providers.len() {
            return Err(HostPlanError::new(
                "E_BINDING_OBSERVATION",
                "Missing provider observation",
            ));
        }
        let mut slots = BTreeMap::new();
        let mut keys = BTreeSet::new();
        for slot in &req.slots {
            if !keys.insert((&slot.importer, &slot.key))
                || slots
                    .insert((slot.importer.as_str(), slot.contract.as_str()), slot)
                    .is_some()
            {
                return Err(HostPlanError::new(
                    "E_BINDING_DUPLICATE",
                    "Duplicate importer slot key or contract",
                ));
            }
            if !providers
                .get(slot.importer.as_str())
                .is_some_and(|p| p.imports.contains(&slot.contract))
            {
                return Err(HostPlanError::new(
                    "E_BINDING_SLOT",
                    format!("Undeclared import {}/{}", slot.importer, slot.key),
                ));
            }
        }
        Ok(Self {
            target,
            root: &req.root,
            providers,
            slots,
            approved: req.approved.iter().collect(),
        })
    }

    fn compatible(&self, p: &Provider) -> bool {
        p.target == self.target.kind
            && p.profile == self.target.profile
            && p.host == self.providers[self.root].host
            && self
                .target
                .hosts
                .iter()
                .any(|h| h.key == p.host && h.profile == p.profile)
            && (p.kind != ProviderKind::TrustedPlugin
                || self.target.plugins.iter().any(|plugin| {
                    plugin.identity == p.identity
                        && plugin
                            .contributions
                            .iter()
                            .any(|c| self.matches_contribution(p, c))
                }))
    }

    fn matches_contribution(&self, p: &Provider, c: &ResolvedContribution) -> bool {
        if c.host != p.host
            || p.artifact.strip_prefix("sha256:") != Some(&c.entry.sha256)
            || c.provides.len() != p.exports.len()
            || c.requires.len() != p.imports.len()
        {
            return false;
        }
        // Match every declared port exactly once. The HK1 requirement fixes
        // both the receiving host and whether the service is named.
        let matches = |port: &RegistrationKey, contract: &str, service: Option<&str>| {
            matches!(port, RegistrationKey::Provider { host, id, version, service_id }
                if host == &p.host && service_id.as_deref() == service
                    && contract == format!("{id}@{version}"))
        };
        p.exports.iter().all(|name| {
            c.provides
                .iter()
                .any(|port| matches(port, name, p.service.as_deref()))
        }) && p.imports.iter().all(|name| {
            let Some(slot) = self.slots.get(&(p.key.as_str(), name.as_str())) else {
                return false;
            };
            matches!(slot.kind, SlotKind::Single | SlotKind::Named)
                && c.requires
                    .iter()
                    .any(|port| matches(port, name, slot.selector.as_deref()))
        })
    }

    fn select(&self, slot: &Slot, path: &[&str]) -> Result<Vec<&'a Provider>, HostPlanError> {
        let error = |code, reason: &str| {
            HostPlanError::new(
                code,
                format!(
                    "{} / {} ({}): {reason}",
                    path.join(" -> "),
                    slot.key,
                    slot.contract
                ),
            )
        };
        let many = matches!(slot.kind, SlotKind::Collection | SlotKind::Pipeline);
        if matches!(slot.kind, SlotKind::Named | SlotKind::Routed) != slot.selector.is_some() {
            return Err(error("E_BINDING_SLOT", "Invalid selector"));
        }
        if slot.choices.len() > MAX_FANOUT {
            return Err(error("E_BINDING_LIMIT", "Too many choices"));
        }
        if !many && slot.choices.len() > 1 {
            return Err(error("E_BINDING_AMBIGUOUS", "Expected one provider"));
        }
        let matches = |p: &Provider| {
            p.kind != ProviderKind::Application
                && p.exports.contains(&slot.contract)
                && match slot.kind {
                    SlotKind::Single => p.service.is_none(),
                    SlotKind::Named => p.service == slot.selector,
                    SlotKind::Routed => {
                        slot.selector.as_ref().is_some_and(|r| p.routes.contains(r))
                    }
                    SlotKind::Collection | SlotKind::Pipeline => true,
                }
        };
        if slot.choices.is_empty() {
            if many {
                return Err(error("E_BINDING_SLOT", "Explicit provider order required"));
            }
            let mut candidates = self
                .providers
                .values()
                .copied()
                .filter(|p| matches(p))
                .peekable();
            if candidates.peek().is_none() {
                return Err(error("E_BINDING_MISSING", "No matching provider"));
            }
            let mut eligible = candidates.filter(|p| self.compatible(p));
            let chosen = eligible
                .next()
                .ok_or_else(|| error("E_BINDING_TARGET", "No compatible provider"))?;
            if eligible.next().is_some() {
                return Err(error(
                    "E_BINDING_AMBIGUOUS",
                    "Pin one of multiple eligible providers",
                ));
            }
            return Ok(vec![chosen]);
        }
        let mut seen = BTreeSet::new();
        slot.choices
            .iter()
            .map(|pin| {
                if !seen.insert(&pin.key) {
                    return Err(error("E_BINDING_DUPLICATE", "Duplicate provider choice"));
                }
                let p = self
                    .providers
                    .get(pin.key.as_str())
                    .copied()
                    .ok_or_else(|| {
                        error(
                            "E_BINDING_MISSING",
                            &format!("Missing provider {}", pin.key),
                        )
                    })?;
                if p.artifact != pin.artifact {
                    return Err(error("E_BINDING_PIN", "Provider artifact differs from pin"));
                }
                if !matches(p) {
                    return Err(error("E_BINDING_CONTRACT", "Provider does not match slot"));
                }
                if !self.compatible(p) {
                    return Err(error("E_BINDING_TARGET", "Incompatible provider"));
                }
                Ok(p)
            })
            .collect()
    }

    fn visit(&self, p: &'a Provider, walk: &mut Walk<'a>) -> Result<usize, HostPlanError> {
        let key = p.key.as_str();
        if walk.path.contains(&key) {
            return Err(HostPlanError::new(
                "E_BINDING_CYCLE",
                format!("{} -> {key}", walk.path.join(" -> ")),
            ));
        }
        let cached = walk.heights.get(key);
        if walk.path.len() + cached.copied().unwrap_or_default() > MAX_DEPTH
            || p.imports.len() > MAX_FANOUT
        {
            return Err(HostPlanError::new(
                "E_BINDING_LIMIT",
                "Dependency depth or import limit exceeded",
            ));
        }
        if let Some(height) = cached {
            return Ok(*height);
        }
        walk.path.push(key);
        for right in &p.rights {
            let grant = Grant {
                recipient: self.target.plan_id.clone(),
                importer: p.key.clone(),
                artifact: p.artifact.clone(),
                right: right.clone(),
            };
            if !self.approved.contains(&grant) {
                return Err(HostPlanError::new(
                    "E_BINDING_GRANT",
                    format!("{} lacks approval for {right}", walk.path.join(" -> ")),
                ));
            }
            walk.grants.push(grant);
        }
        let mut height = 0;
        for contract in p.imports.iter().collect::<BTreeSet<_>>() {
            let slot = self.slots.get(&(key, contract.as_str())).ok_or_else(|| {
                HostPlanError::new(
                    "E_BINDING_SLOT",
                    format!("{} missing slot for {contract}", walk.path.join(" -> ")),
                )
            })?;
            let mut providers = Vec::new();
            for child in self.select(slot, &walk.path)? {
                if p.kind == ProviderKind::TrustedPlugin
                    && child.kind != ProviderKind::TrustedPlugin
                {
                    return Err(HostPlanError::new(
                        "E_BINDING_TARGET",
                        "A registered plugin requirement needs its HK1 provider",
                    ));
                }
                height = height.max(1 + self.visit(child, walk)?);
                providers.push(Pin {
                    key: child.key.clone(),
                    artifact: child.artifact.clone(),
                });
            }
            walk.locks.push(Lock {
                importer: p.key.clone(),
                slot: slot.key.clone(),
                providers,
            });
        }
        walk.path.pop();
        walk.heights.insert(key, height);
        walk.order.push(p.key.clone());
        Ok(height)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_plan::{
        VersionedId,
        bindings::Observation,
        native::{NativeKit, Platform, Selection},
    };

    const RUN: &str = "sample:job/run@1.0.0";
    const READ: &str = "sample:data/read@1.0.0";

    struct Kit;
    impl NativeKit for Kit {
        fn selection(&self) -> Selection {
            Selection {
                kit: VersionedId {
                    id: "sample:kit".into(),
                    version: "1.0.0".into(),
                },
                profile: VersionedId {
                    id: "sample:profile".into(),
                    version: "1.0.0".into(),
                },
                application: "a".repeat(64),
                config: "b".repeat(64),
                options: serde_json::json!({}),
            }
        }
    }

    fn observe(req: &mut Request) {
        req.observed = req
            .providers
            .iter()
            .map(|p| Observation {
                key: p.key.clone(),
                artifact: p.artifact.clone(),
                imports: p.imports.clone(),
                exports: p.exports.clone(),
            })
            .collect();
    }

    fn fixture() -> (Request, ResolvedHostPlan) {
        let target = Kit.plan(Platform::Headless, &"f".repeat(64)).unwrap();
        let provider = |key: &str, import: &str, export: &str| Provider {
            key: key.into(),
            identity: VersionedId {
                id: format!("sample:{key}"),
                version: "1.0.0".into(),
            },
            stateless: key != "app",
            kind: if key == "app" {
                ProviderKind::Application
            } else {
                ProviderKind::Component
            },
            profile: target.profile.clone(),
            target: target.kind.clone(),
            host: "application".into(),
            artifact: format!("sha256:{}", key[..1].repeat(64)),
            lock_digest: format!("sha256:{}", "e".repeat(64)),
            origin: "local".into(),
            trust: "reviewed".into(),
            service: None,
            routes: vec![],
            imports: if import.is_empty() {
                vec![]
            } else {
                vec![import.into()]
            },
            exports: if export.is_empty() {
                vec![]
            } else {
                vec![export.into()]
            },
            rights: vec![],
        };
        let mut providers = vec![
            provider("app", RUN, ""),
            provider("blue", READ, RUN),
            provider("cyan", READ, RUN),
            provider("data", "", READ),
        ];
        providers[3].rights.push("read".into());
        let grant = Grant {
            recipient: target.plan_id.clone(),
            importer: "data".into(),
            artifact: providers[3].artifact.clone(),
            right: "read".into(),
        };
        let choices = [2usize, 1].map(|i| Pin {
            key: providers[i].key.clone(),
            artifact: providers[i].artifact.clone(),
        });
        let mut slots = vec![Slot {
            importer: "app".into(),
            key: "jobs".into(),
            contract: RUN.into(),
            kind: SlotKind::Pipeline,
            selector: None,
            choices: choices.into(),
        }];
        slots.extend(["blue", "cyan"].map(|importer| Slot {
            importer: importer.into(),
            key: "source".into(),
            contract: READ.into(),
            kind: SlotKind::Single,
            selector: None,
            choices: vec![],
        }));
        let mut req = Request {
            schema_version: 1,
            development_host: "dev".into(),
            target: serde_json::json!(target),
            runtime: target.profile.clone(),
            root: "app".into(),
            providers,
            observed: vec![],
            slots,
            approved: vec![grant],
            previous: None,
        };
        observe(&mut req);
        (req, target)
    }

    #[test]
    fn plugin_requirements_preserve_host_service_and_registration() {
        use crate::host_plan::ResolvedPlugin;
        let (mut req, mut target) = fixture();
        let port = |id: &str, service: Option<&str>| RegistrationKey::Provider {
            host: "application".into(),
            id: id.into(),
            version: "1.0.0".into(),
            service_id: service.map(str::to_owned),
        };
        let read = port("sample:data/read", Some("primary"));
        req.providers[3].service = Some("primary".into());
        for slot in &mut req.slots[1..] {
            slot.kind = SlotKind::Named;
            slot.selector = Some("primary".into());
        }
        for (index, provides, requires) in [
            (1, port("sample:job/run", None), vec![read.clone()]),
            (3, read, vec![]),
        ] {
            let p = &mut req.providers[index];
            p.kind = ProviderKind::TrustedPlugin;
            let mut entry = target.application.clone();
            entry.sha256 = p.artifact.strip_prefix("sha256:").unwrap().into();
            target.plugins.push(ResolvedPlugin {
                key: p.key.clone(),
                identity: p.identity.clone(),
                hooks: vec![],
                contributions: vec![ResolvedContribution {
                    key: p.key.clone(),
                    host: p.host.clone(),
                    entry,
                    provides: vec![provides],
                    requires,
                    options: serde_json::json!({}),
                }],
            });
        }
        resolve(&req, &target).unwrap();
        req.providers[3].kind = ProviderKind::Component;
        assert_eq!(resolve(&req, &target).unwrap_err().code, "E_BINDING_TARGET");
        req.providers[3].kind = ProviderKind::TrustedPlugin;
        let mut wrong = target.clone();
        wrong.plugins[0].contributions[0].requires[0] = port("sample:data/read", Some("other"));
        assert_eq!(resolve(&req, &wrong).unwrap_err().code, "E_BINDING_TARGET");
        target.plugins[0].contributions[0].host = "other".into();
        assert_eq!(resolve(&req, &target).unwrap_err().code, "E_BINDING_TARGET");
    }

    #[test]
    fn shared_dependencies_are_reviewed_once_in_explicit_order() {
        let (mut req, target) = fixture();
        let result = resolve(&req, &target).unwrap();
        assert_eq!(result.order, ["data", "cyan", "blue", "app"]);
        assert_eq!(result.locks[0].providers, req.slots[0].choices);
        assert_eq!(result.grants, req.approved);
        req.providers.reverse();
        req.slots.reverse();
        req.observed.reverse();
        assert_eq!(resolve(&req, &target).unwrap(), result);
    }

    #[test]
    fn exclusive_slots_do_not_fall_back_or_accept_unreachable_bindings() {
        let (mut req, target) = fixture();
        let mut pin = req.slots[0].choices.remove(0);
        req.slots[0].kind = SlotKind::Single;
        req.slots[0].choices.clear();
        assert_eq!(
            resolve(&req, &target).unwrap_err().code,
            "E_BINDING_AMBIGUOUS"
        );
        pin.artifact = req.providers[1].artifact.clone();
        req.slots[0].choices.push(pin);
        assert_eq!(resolve(&req, &target).unwrap_err().code, "E_BINDING_PIN");
        req.slots[0].choices.clear();
        req.slots[0].kind = SlotKind::Named;
        req.slots[0].selector = Some("preferred".into());
        req.providers[2].service = Some("preferred".into());
        assert_eq!(
            resolve(&req, &target).unwrap_err().code,
            "E_BINDING_UNREACHABLE"
        );
        req.slots.remove(1);
        assert_eq!(
            resolve(&req, &target).unwrap().order,
            ["data", "cyan", "app"]
        );
        req.slots[0].kind = SlotKind::Routed;
        assert_eq!(
            resolve(&req, &target).unwrap_err().code,
            "E_BINDING_MISSING"
        );
        req.providers[2].routes.push("preferred".into());
        assert_eq!(
            resolve(&req, &target).unwrap().order,
            ["data", "cyan", "app"]
        );
    }

    #[test]
    fn neither_parent_approval_nor_old_artifact_approves_a_child() {
        let (mut req, target) = fixture();
        req.approved[0].importer = "cyan".into();
        assert_eq!(resolve(&req, &target).unwrap_err().code, "E_BINDING_GRANT");
        req.approved[0].importer = "data".into();
        req.approved[0].artifact = req.providers[2].artifact.clone();
        assert_eq!(resolve(&req, &target).unwrap_err().code, "E_BINDING_GRANT");
    }

    #[test]
    fn drift_is_denied_before_walking_a_cycle() {
        let (mut req, target) = fixture();
        req.providers[3].imports.push(RUN.into());
        let mut slot = req.slots[0].clone();
        slot.importer = "data".into();
        req.slots.push(slot);
        assert_eq!(
            resolve(&req, &target).unwrap_err().code,
            "E_BINDING_OBSERVATION"
        );
        observe(&mut req);
        let err = resolve(&req, &target).unwrap_err();
        assert_eq!(err.code, "E_BINDING_CYCLE");
        assert_eq!(err.message, "app -> cyan -> data -> cyan");
    }
}
