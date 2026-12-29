//! Inert provider binding review for a verified HK1 target. All observations,
//! recipient pins and authority ceilings come from the caller. This module
//! neither inspects the filesystem nor installs, grants or activates anything.
use super::{
    HostPlanError, VersionedId, canonical_host_json, validate_local_key, validate_versioned_id,
    verify_resolved_host_plan,
};
use crate::workspace::{content_digest, is_valid_digest};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

mod resolve;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub schema_version: u32,
    pub development_host: String,
    pub target: Value,
    pub runtime: VersionedId,
    pub root: String,
    pub providers: Vec<Provider>,
    pub observed: Vec<Observation>,
    pub slots: Vec<Slot>,
    pub approved: Vec<Grant>,
    pub previous: Option<State>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderKind {
    Application,
    Component,
    TrustedPlugin,
    Cargo,
    Npm,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Provider {
    pub key: String,
    pub identity: VersionedId,
    pub kind: ProviderKind,
    /// Host-reviewed lifecycle declaration. Absence requires a restart.
    #[serde(default)]
    pub stateless: bool,
    pub profile: VersionedId,
    pub target: String,
    pub host: String,
    pub artifact: String,
    pub lock_digest: String,
    pub origin: String,
    pub trust: String,
    pub service: Option<String>,
    pub routes: Vec<String>,
    pub imports: Vec<String>,
    pub exports: Vec<String>,
    pub rights: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Observation {
    pub key: String,
    pub artifact: String,
    pub imports: Vec<String>,
    pub exports: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SlotKind {
    Single,
    Named,
    Collection,
    Pipeline,
    Routed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Slot {
    pub importer: String,
    pub key: String,
    pub contract: String,
    pub kind: SlotKind,
    pub selector: Option<String>,
    pub choices: Vec<Pin>,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Pin {
    pub key: String,
    pub artifact: String,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Grant {
    pub recipient: String,
    pub importer: String,
    pub artifact: String,
    pub right: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Lock {
    pub importer: String,
    pub slot: String,
    pub providers: Vec<Pin>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Resolution {
    pub order: Vec<String>,
    pub locks: Vec<Lock>,
    pub grants: Vec<Grant>,
}

/// The prior reviewed state is data. It carries no approval into a new request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct State {
    pub digest: String,
    pub root: String,
    pub development_host: String,
    pub target_plan_id: String,
    pub runtime: VersionedId,
    pub build_inputs: String,
    pub providers: Vec<Provider>,
    pub slots: Vec<Slot>,
    pub locks: Vec<Lock>,
    pub grants: Vec<Grant>,
}

type Result<T> = std::result::Result<T, HostPlanError>;

fn check(valid: bool, code: &'static str, detail: &'static str) -> Result<()> {
    if valid {
        Ok(())
    } else {
        Err(HostPlanError::new(code, detail))
    }
}

fn atom(s: &str) -> bool {
    !s.is_empty() && s.len() <= 256 && s.trim() == s && !s.chars().any(char::is_control)
}

// HK1 registrations also use whole-number revisions (e.g. status@1).
fn number(s: &str) -> bool {
    !s.is_empty() && (s == "0" || !s.starts_with('0')) && s.bytes().all(|b| b.is_ascii_digit())
}

fn exact_version(s: &str) -> bool {
    let identifiers = |text: &str, prerelease: bool| {
        text.split('.').all(|part| {
            !part.is_empty()
                && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                && (!prerelease || !part.bytes().all(|b| b.is_ascii_digit()) || number(part))
        })
    };
    let (base, build) = s.split_once('+').map_or((s, None), |(a, b)| (a, Some(b)));
    let (core, pre) = base
        .split_once('-')
        .map_or((base, None), |(a, b)| (a, Some(b)));
    core.split('.').count() == 3
        && core.split('.').all(number)
        && pre.is_none_or(|v| identifiers(v, true))
        && build.is_none_or(|v| identifiers(v, false))
}

fn identity(id: &VersionedId) -> Result<()> {
    check(
        validate_versioned_id(id).is_ok() && exact_version(&id.version),
        "E_BINDING_SCHEMA",
        "Expected a versioned identity",
    )
}

fn contract_name(value: &str) -> bool {
    let Some((id, version)) = value.split_once('@') else {
        return false;
    };
    let Some((package, interface)) = id.split_once('/') else {
        return false;
    };
    package
        .split_once(':')
        .is_some_and(|(_, name)| !name.is_empty())
        && !interface.is_empty()
        && !interface.contains('/')
        && validate_versioned_id(&VersionedId {
            id: id.into(),
            version: "0.0.0".into(),
        })
        .is_ok()
        && (number(version) || exact_version(version))
}

fn strings(values: &[String], contract: bool) -> Result<()> {
    let mut seen = BTreeSet::new();
    check(
        values.len() <= 64
            && values.iter().all(|value| {
                atom(value) && seen.insert(value) && (!contract || contract_name(value))
            }),
        "E_BINDING_SCHEMA",
        "Expected distinct bounded names and exact contract versions",
    )
}

fn validate(req: &Request) -> Result<()> {
    check(
        req.schema_version == 1 && atom(&req.development_host),
        "E_BINDING_SCHEMA",
        "Expected binding request v1",
    )?;
    identity(&req.runtime)?;
    validate_local_key(&req.root)?;
    check(
        (1..=128).contains(&req.providers.len())
            && req.observed.len() <= 128
            && req.slots.len() <= 512
            && req.approved.len() <= 512,
        "E_BINDING_LIMIT",
        "Binding inventory limit",
    )?;
    for provider in &req.providers {
        validate_local_key(&provider.key)?;
        identity(&provider.identity)?;
        identity(&provider.profile)?;
        check(
            is_valid_digest(&provider.artifact)
                && is_valid_digest(&provider.lock_digest)
                && atom(&provider.origin)
                && atom(&provider.trust)
                && atom(&provider.target)
                && provider.service.as_deref().is_none_or(atom),
            "E_BINDING_SCHEMA",
            "Invalid provider identity or provenance",
        )?;
        strings(&provider.imports, true)?;
        strings(&provider.exports, true)?;
        strings(&provider.routes, false)?;
        strings(&provider.rights, false)?;
    }
    for observation in &req.observed {
        validate_local_key(&observation.key)?;
        check(
            is_valid_digest(&observation.artifact),
            "E_BINDING_OBSERVATION",
            "Invalid observed digest",
        )?;
        strings(&observation.imports, true)?;
        strings(&observation.exports, true)?;
    }
    for slot in &req.slots {
        validate_local_key(&slot.key)?;
        validate_local_key(&slot.importer)?;
        check(
            atom(&slot.contract)
                && contract_name(&slot.contract)
                && slot.selector.as_deref().is_none_or(atom),
            "E_BINDING_SLOT",
            "Invalid slot selector",
        )?;
        for choice in &slot.choices {
            validate_local_key(&choice.key)?;
            check(
                is_valid_digest(&choice.artifact),
                "E_BINDING_PIN",
                "Invalid recipient pin",
            )?;
        }
    }
    let mut seen = BTreeSet::new();
    for grant in &req.approved {
        validate_local_key(&grant.importer)?;
        check(
            super::is_hex64(&grant.recipient)
                && atom(&grant.right)
                && is_valid_digest(&grant.artifact)
                && seen.insert(grant),
            "E_BINDING_GRANT",
            "Invalid or duplicate approval",
        )?;
    }
    Ok(())
}

fn digest(value: &Value) -> Result<String> {
    Ok(content_digest(&canonical_host_json(value)?))
}

fn state_id(state: &State) -> Result<String> {
    let mut value = json!(state);
    value.as_object_mut().unwrap().remove("digest");
    digest(&json!(["loop-binding-state-v1", value]))
}

fn index(locks: &[Lock]) -> BTreeMap<(&str, &str), &[Pin]> {
    locks
        .iter()
        .map(|x| {
            (
                (x.importer.as_str(), x.slot.as_str()),
                x.providers.as_slice(),
            )
        })
        .collect()
}

fn changes(before: Option<&State>, after: &State) -> (Vec<Value>, Value) {
    let old = index(before.map_or(&[], |s| s.locks.as_slice()));
    let new = index(&after.locks);
    let locks = old
        .keys()
        .chain(new.keys())
        .copied()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter_map(|key| {
            let from = old.get(&key).copied().unwrap_or_default();
            let to = new.get(&key).copied().unwrap_or_default();
            (from != to).then(|| json!({"importer":key.0,"slot":key.1,"before":from,"after":to}))
        })
        .collect();
    let old: BTreeSet<_> = before.into_iter().flat_map(|s| &s.grants).collect();
    let new: BTreeSet<_> = after.grants.iter().collect();
    (
        locks,
        json!({"added":new.difference(&old).collect::<Vec<_>>(),
        "removed":old.difference(&new).collect::<Vec<_>>()}),
    )
}

// This is a review of minimum work. A live candidate still requires the
// separately authorized host to qualify a safe instance cutover.
fn action(before: Option<&State>, after: &State) -> &'static str {
    let Some(old) = before else {
        return if after
            .providers
            .iter()
            .any(|p| matches!(p.kind, ProviderKind::Cargo | ProviderKind::Npm))
        {
            "rebuild"
        } else {
            "restart"
        };
    };
    if old == after {
        return "unchanged";
    }
    let mut restart = old.target_plan_id != after.target_plan_id
        || old.development_host != after.development_host
        || old.grants != after.grants;
    if old.runtime != after.runtime || old.build_inputs != after.build_inputs {
        return "rebuild";
    }
    for (a, b) in [(old, after), (after, old)] {
        // Reordering a pipeline or rerouting between already selected offers
        // can leave the provider set unchanged. Inspect both ends of each edit.
        let other = index(&b.locks);
        let moved: BTreeSet<_> = a
            .locks
            .iter()
            .filter(|lock| {
                other
                    .get(&(lock.importer.as_str(), lock.slot.as_str()))
                    .copied()
                    != Some(lock.providers.as_slice())
            })
            .flat_map(|lock| lock.providers.iter().map(|pin| pin.key.as_str()))
            .collect();
        for p in &a.providers {
            if !moved.contains(p.key.as_str()) && b.providers.contains(p) {
                continue;
            }
            match p.kind {
                ProviderKind::Cargo | ProviderKind::Npm => return "rebuild",
                ProviderKind::Component
                    if p.stateless && p.rights.is_empty() && p.imports.is_empty() => {}
                _ => restart = true,
            }
        }
    }
    // Both lists are sorted by importer and key. A live leaf swap must
    // never mask an independent change to the rules of a slot.
    let rules_changed = old.slots.len() != after.slots.len()
        || old.slots.iter().zip(&after.slots).any(|(a, b)| {
            a.importer != b.importer
                || a.key != b.key
                || a.contract != b.contract
                || a.kind != b.kind
                || a.selector != b.selector
                || a.choices.is_empty() != b.choices.is_empty()
        });
    if restart || rules_changed {
        "restart"
    } else {
        "live"
    }
}

fn named_records(input: &Value, wire: &Value) -> bool {
    match (input, wire) {
        (Value::Object(a), Value::Object(b)) => a
            .iter()
            .all(|(k, v)| b.get(k).is_some_and(|out| named_records(v, out))),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(v, out)| named_records(v, out))
        }
        _ => input == wire,
    }
}

/// Preview deployment-independent provider choices, never runtime authority.
/// Observations must come from a trusted, static inspection of the pinned bytes.
/// Errors leave the supplied prior state untouched and return no partial plan.
pub fn preview(value: &Value) -> Result<Value> {
    const LIMIT: usize = 1 << 20;
    check(
        canonical_host_json(value)?.len() <= LIMIT,
        "E_BINDING_LIMIT",
        "Request exceeds 1 MiB",
    )?;
    let mut req: Request = serde_json::from_value(value.clone())
        .map_err(|_| HostPlanError::new("E_BINDING_SCHEMA", "Invalid binding request"))?;
    // Serde also accepts positional arrays for structs. The JSON API has
    // named records only. Check the shape before resolving any slot.
    check(
        named_records(value, &json!(req)),
        "E_BINDING_SCHEMA",
        "Expected named binding records",
    )?;
    validate(&req)?;
    for p in &mut req.providers {
        p.imports.sort();
        p.exports.sort();
        p.rights.sort();
        p.routes.sort();
    }
    for obs in &mut req.observed {
        obs.imports.sort();
        obs.exports.sort();
    }
    let target = verify_resolved_host_plan(&req.target)?;
    if let Some(prior) = &req.previous {
        check(
            prior.root == req.root && prior.digest == state_id(prior)?,
            "E_BINDING_STALE",
            "Prior state was changed or belongs to another root",
        )?;
    }
    let resolved = resolve::resolve(&req, &target)?;
    let mut providers: Vec<_> = req
        .providers
        .iter()
        .filter(|p| resolved.order.contains(&p.key))
        .cloned()
        .collect();
    providers.sort_by(|a, b| a.key.cmp(&b.key));
    let mut slots = req.slots.clone();
    slots.sort_by(|a, b| (&a.importer, &a.key).cmp(&(&b.importer, &b.key)));
    let mut state = State {
        digest: String::new(),
        root: req.root,
        development_host: req.development_host,
        target_plan_id: target.plan_id.clone(),
        runtime: req.runtime,
        providers,
        slots,
        build_inputs: digest(&json!([target.inputs.lock_digests, target.toolchain]))?,
        locks: resolved.locks,
        grants: resolved.grants,
    };
    state.digest = state_id(&state)?;
    let (locks, grants) = changes(req.previous.as_ref(), &state);
    let mut observed = req.observed;
    observed.sort_by(|a, b| a.key.cmp(&b.key));
    let mut report = json!({
        "schemaVersion":1, "state":state, "order":resolved.order, "observed":observed,
        "target":{"id":target.target_id,"kind":target.kind,"kit":target.kit,"profile":target.profile,
            "configDigest":target.inputs.config_digest,"source":target.inputs.source_snapshot_digest,
            "toolchain":target.toolchain,"locks":target.inputs.lock_digests},
        "lockDelta":locks,"grantDelta":grants,"action":action(req.previous.as_ref(), &state),
        "rollback":req.previous.as_ref().map(|p| &p.digest), "activated":false,
    });
    report["planId"] = digest(&json!(["loop-binding-plan-v1", report]))?.into();
    check(
        canonical_host_json(&report)?.len() <= LIMIT,
        "E_BINDING_LIMIT",
        "Receipt exceeds 1 MiB",
    )?;
    Ok(report)
}
