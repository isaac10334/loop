//! Admission checks for dynamic Component transfers and trap-only WASI stubs.
use anyhow::{Context, Result, bail, ensure};
use wasmtime::component::{
    Component,
    types::{ComponentFunc, ComponentItem, Type},
};
const MAX_DEPTH: usize = 32;
const SCHEMA_NODES: usize = 4096;
const MAX_EXPANSION: usize = 8192;
pub const TRANSFER_BYTES: usize = 4 * 1024 * 1024;

// Wasmtime lifts trap parameters even though the callback always fails. Admit
// only list slots that need no unmetered expansion: the normal transfer ceiling
// then suffices during initialization, calls (including realloc) and cleanup.
pub fn check_trap_imports(component: &Component) -> Result<()> {
    check_other_imports(component, &[])
}

pub(crate) fn check_other_imports(component: &Component, typed: &[(&str, &str)]) -> Result<()> {
    fn check(item: ComponentItem, left: &mut usize) -> Result<()> {
        *left = left
            .checked_sub(1)
            .context("E_WIT_BUDGET: too many trap imports")?;
        match item {
            ComponentItem::ComponentFunc(f) => {
                ensure!(
                    !f.async_() && f.results().len() <= 1,
                    "E_WIT_PROFILE: unsupported trap signature"
                );
                // Results are placeholders only: no values return from the stub.
                let factor = lift_factor(f.params().map(|(_, ty)| ty), Lift::Trap, left)?;
                ensure!(
                    factor == 1,
                    "E_WIT_BUDGET: compound trap import list element"
                );
            }
            ComponentItem::Type(_) | ComponentItem::Resource(_) => {}
            _ => bail!("E_WIT_GRANTS: unsupported trap import"),
        }
        Ok(())
    }

    let engine = component.engine();
    let mut left = SCHEMA_NODES;
    for (name, import) in component.component_type().imports(engine) {
        if let Some((_, method)) = typed.iter().find(|(port, _)| *port == name) {
            let ComponentItem::ComponentInstance(instance) = import.ty else {
                bail!("E_WIT_PROFILE: expected interface {name}");
            };
            let mut found = false;
            for (member, export) in instance.exports(engine) {
                match export.ty {
                    ComponentItem::ComponentFunc(_) if typed.contains(&(name, member)) => {
                        found = true
                    }
                    ComponentItem::Type(_) => (),
                    _ => bail!("E_WIT_PROFILE: unexpected member {name}#{member}"),
                }
            }
            ensure!(found, "E_WIT_PROFILE: missing {name}#{method}");
            continue;
        }
        ensure!(
            name.starts_with("wasi:"),
            "E_WIT_GRANTS: denied import {name}"
        );
        // WIT interfaces have one level of members. Reject nested instances
        // rather than letting the recursive linker create unchecked stubs.
        match import.ty {
            ComponentItem::ComponentInstance(instance) => {
                for (member, export) in instance.exports(engine) {
                    check(export.ty, &mut left)
                        .with_context(|| format!("trap import {name}#{member}"))?;
                }
            }
            item => check(item, &mut left).with_context(|| format!("trap import {name}"))?,
        }
    }
    Ok(())
}

#[test]
fn typed_ports_cannot_smuggle_extra_trap_members() -> Result<()> {
    let bytes = wat::parse_str(
        r#"(component
        (import "loopkit:runtime/lookup@0.1.0" (instance
            (export "get" (func)) (export "unexpected" (func)))))"#,
    )?;
    let component = Component::from_binary(&wasmtime::Engine::default(), &bytes)?;
    assert!(check_trap_imports(&component).is_err());
    let error =
        check_other_imports(&component, &[("loopkit:runtime/lookup@0.1.0", "get")]).unwrap_err();
    assert!(error.to_string().contains("#unexpected"));
    Ok(())
}

#[derive(Clone, Copy)]
enum Lift {
    Export,
    Trap,
}

pub fn transfer_limit(func: &ComponentFunc) -> Result<usize> {
    let mut left = SCHEMA_NODES;
    Ok(TRANSFER_BYTES / lift_factor(func.results(), Lift::Export, &mut left)?)
}

// Wasmtime charges each list slot as one dynamic Val. A slot can itself
// expand into an unmetered tuple or record with cloned names. Bound fixed
// aggregates and track the largest expansion per separately charged slot.
fn lift_factor(types: impl Iterator<Item = Type>, lift: Lift, left: &mut usize) -> Result<usize> {
    fn shape(
        ty: Type,
        depth: usize,
        left: &mut usize,
        factor: &mut usize,
        lift: Lift,
    ) -> Result<usize> {
        // Empty cases have no child type, but walking a repeated type still
        // visits every name. Charge that work before traversing the cases.
        let names = match &ty {
            Type::Variant(t) => t.cases().len(),
            Type::Enum(t) => t.names().len(),
            Type::Flags(t) => t.names().len(),
            _ => 0,
        };
        ensure!(
            depth <= MAX_DEPTH && *left > names,
            "E_WIT_BUDGET: transfer schema too large"
        );
        *left -= 1 + names;
        let mut child = |t| shape(t, depth + 1, left, factor, lift);
        let cost = match ty {
            Type::Bool
            | Type::S8
            | Type::U8
            | Type::S16
            | Type::U16
            | Type::S32
            | Type::U32
            | Type::S64
            | Type::U64
            | Type::Float32
            | Type::Float64
            | Type::String
            | Type::Char => 1,
            // A stub may mention WASI resources; no provider or handles are
            // installed. The JSON export profile still rejects these types.
            Type::Own(_) | Type::Borrow(_) if matches!(lift, Lift::Trap) => 1,
            Type::Flags(t) if matches!(lift, Lift::Trap) => {
                // Every flag can be set, so every name can be cloned at once.
                t.names().fold(1usize, |sum, name| {
                    sum.saturating_add(1 + name.len().div_ceil(32))
                })
            }
            Type::List(list) => {
                let slot = child(list.ty())?;
                *factor = (*factor).max(slot);
                1
            }
            Type::Record(fields) => {
                let mut sum = 1;
                for field in fields.fields() {
                    sum += 1 + field.name.len().div_ceil(32) + child(field.ty)?;
                }
                sum
            }
            Type::Tuple(t) => t
                .types()
                .try_fold(1, |sum, ty| child(ty).map(|c| sum + c))?,
            Type::Result(t) => {
                1 + t
                    .ok()
                    .map(&mut child)
                    .transpose()?
                    .unwrap_or(0)
                    .max(t.err().map(child).transpose()?.unwrap_or(0))
            }
            Type::Option(t) => 1 + child(t.ty())?,
            Type::Variant(t) => {
                let mut max = 0;
                for case in t.cases() {
                    max = max.max(
                        case.name.len().div_ceil(32)
                            + case.ty.map(&mut child).transpose()?.unwrap_or(0),
                    );
                }
                1 + max
            }
            Type::Enum(t) => 1 + t.names().map(str::len).max().unwrap_or(0).div_ceil(32),
            _ => bail!("E_WIT_PROFILE: unsupported transfer type"),
        };
        ensure!(
            cost <= MAX_EXPANSION,
            "E_WIT_BUDGET: transfer schema expansion too large"
        );
        Ok(cost)
    }
    let mut factor = 1;
    // Fixed aggregates can repeat long field names even without a list.
    // Count these across the entire parameter/result vector, not per field.
    let mut fixed = 0;
    for ty in types {
        fixed += shape(ty, 0, left, &mut factor, lift)?;
        ensure!(
            fixed <= MAX_EXPANSION,
            "E_WIT_BUDGET: transfer schema expansion too large"
        );
    }
    Ok(factor)
}
