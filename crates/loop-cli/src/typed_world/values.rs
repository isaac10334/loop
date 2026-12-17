//! JSON spelling for synchronous WIT values. Use WIT field names, not Rust
//! identifiers. Round finite floats to their declared width; never drop fields.
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Map, Value, json};
use wasmtime::component::{
    Component, Val,
    types::{ComponentFunc, ComponentItem, Type},
};

const MAX_NODES: usize = 65_536;
const MAX_DEPTH: usize = 32;
const SCHEMA_NODES: usize = 4096;
const MAX_EXPANSION: usize = 8192;
pub(super) const TRANSFER_BYTES: usize = 4 * 1024 * 1024;

fn tag(value: &Value) -> Result<(&str, &Value)> {
    let obj = value
        .as_object()
        .context("expected a single tagged object")?;
    ensure!(obj.len() == 1, "expected one tag");
    let (key, payload) = obj.iter().next().unwrap();
    Ok((key, payload))
}

pub(super) fn args(func: &ComponentFunc, value: &Value) -> Result<Vec<Val>> {
    let object = value.as_object().context("args must be a named object")?;
    ensure!(func.params().len() == object.len(), "wrong argument count");
    let mut left = MAX_NODES;
    func.params()
        .map(|(name, ty)| {
            let input = object
                .get(name)
                .with_context(|| format!("missing argument {name}"))?;
            lower(&ty, input, 0, &mut left).with_context(|| format!("argument {name}"))
        })
        .collect()
}

// Wasmtime lifts trap parameters even though the callback always fails. Admit
// only list slots that need no unmetered expansion: the normal transfer ceiling
// then suffices during initialization, calls (including realloc) and cleanup.
pub(super) fn check_trap_imports(component: &Component) -> Result<()> {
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

#[derive(Clone, Copy)]
enum Lift {
    Export,
    Trap,
}

pub(super) fn transfer_limit(func: &ComponentFunc) -> Result<usize> {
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

pub(super) fn expected(func: &ComponentFunc, v: &Value) -> Result<Vec<Val>> {
    match func.results().next() {
        Some(ty) => {
            let mut left = MAX_NODES;
            let val = lower(&ty, v, 0, &mut left)?;
            output(&val)?; // Apply the same finite-number and output budget checks.
            Ok(vec![val])
        }
        None if v.is_null() => Ok(vec![]),
        _ => bail!("expected null for void result"),
    }
}

fn lower(ty: &Type, v: &Value, depth: usize, left: &mut usize) -> Result<Val> {
    ensure!(
        depth <= MAX_DEPTH && *left > 0,
        "E_WIT_BUDGET: input shape too large"
    );
    *left -= 1;
    let mut child = |ty: &Type, value: &Value| lower(ty, value, depth + 1, left);
    let signed = || v.as_i64().context("expected signed integer");
    let unsigned = || v.as_u64().context("expected unsigned integer");
    let text = || v.as_str().context("expected string");
    let array = || v.as_array().context("expected array");
    Ok(match ty {
        Type::Bool => Val::Bool(v.as_bool().context("expected boolean")?),
        Type::U8 => Val::U8(unsigned()?.try_into()?),
        Type::U16 => Val::U16(unsigned()?.try_into()?),
        Type::U32 => Val::U32(unsigned()?.try_into()?),
        Type::U64 => Val::U64(unsigned()?),
        Type::S8 => Val::S8(signed()?.try_into()?),
        Type::S16 => Val::S16(signed()?.try_into()?),
        Type::S32 => Val::S32(signed()?.try_into()?),
        Type::S64 => Val::S64(signed()?),
        Type::Float32 => {
            let f = v.as_f64().context("expected number")? as f32;
            ensure!(f.is_finite(), "nonfinite f32");
            Val::Float32(f)
        }
        Type::Float64 => Val::Float64(v.as_f64().context("expected number")?),
        Type::Char => {
            let mut chars = text()?.chars();
            let c = chars.next().context("empty char")?;
            ensure!(chars.next().is_none(), "expected one scalar");
            Val::Char(c)
        }
        Type::String => Val::String(text()?.to_owned()),
        Type::List(list) => {
            let element = list.ty();
            Val::List(
                array()?
                    .iter()
                    .map(|item| child(&element, item))
                    .collect::<Result<_>>()?,
            )
        }
        Type::Record(record) => {
            let fields = v.as_object().context("expected record")?;
            ensure!(fields.len() == record.fields().len(), "wrong field count");
            Val::Record(
                record
                    .fields()
                    .map(|f| {
                        let field = fields
                            .get(f.name)
                            .with_context(|| format!("missing field {}", f.name))?;
                        Ok((
                            f.name.to_string(),
                            child(&f.ty, field).with_context(|| format!("field {}", f.name))?,
                        ))
                    })
                    .collect::<Result<_>>()?,
            )
        }
        Type::Tuple(tuple) => {
            let items = array()?;
            ensure!(items.len() == tuple.types().len(), "wrong tuple length");
            Val::Tuple(
                tuple
                    .types()
                    .zip(items)
                    .map(|(ty, item)| child(&ty, item))
                    .collect::<Result<_>>()?,
            )
        }
        Type::Enum(names) => {
            let name = text()?;
            ensure!(names.names().any(|n| n == name), "unknown enum case");
            Val::Enum(name.to_owned())
        }
        Type::Option(_) if v.is_null() => Val::Option(None),
        Type::Option(option) => {
            let (key, value) = tag(v)?;
            ensure!(key == "some", "expected some or null");
            Val::Option(Some(Box::new(child(&option.ty(), value)?)))
        }
        Type::Variant(_) | Type::Result(_) => {
            let (name, payload) = tag(v)?;
            let inner = match ty {
                Type::Variant(variant) => {
                    variant
                        .cases()
                        .find(|c| c.name == name)
                        .context("unknown variant case")?
                        .ty
                }
                Type::Result(r) if name == "ok" => r.ok(),
                Type::Result(r) if name == "err" => r.err(),
                _ => bail!("unknown result case"),
            };
            let value = match inner {
                Some(t) => Some(Box::new(child(&t, payload)?)),
                None => {
                    ensure!(payload.is_null(), "expected null for empty case");
                    None
                }
            };
            if matches!(ty, Type::Variant(_)) {
                Val::Variant(name.into(), value)
            } else if name == "ok" {
                Val::Result(Ok(value))
            } else {
                Val::Result(Err(value))
            }
        }
        _ => bail!("E_WIT_PROFILE: unsupported input type"),
    })
}

pub(super) fn output(item: &Val) -> Result<Value> {
    let mut left = MAX_NODES;
    let value = lift(item, 0, &mut left)?;
    ensure!(
        serde_json::to_vec(&value)?.len() as u64 <= super::JSON_BYTES,
        "E_WIT_BUDGET: result too large"
    );
    Ok(value)
}

fn lift(item: &Val, depth: usize, left: &mut usize) -> Result<Value> {
    ensure!(
        depth <= MAX_DEPTH && *left > 0,
        "E_WIT_BUDGET: output shape too large"
    );
    *left -= 1;
    let mut child = |v: &Val| lift(v, depth + 1, left);
    Ok(match item {
        Val::Bool(n) => json!(n),
        Val::U8(n) => json!(n),
        Val::U16(n) => json!(n),
        Val::U32(n) => json!(n),
        Val::U64(n) => json!(n),
        Val::S8(n) => json!(n),
        Val::S16(n) => json!(n),
        Val::S32(n) => json!(n),
        Val::S64(n) => json!(n),
        Val::Float32(n) if n.is_finite() => json!(n),
        Val::Float64(n) if n.is_finite() => json!(n),
        Val::Char(c) => json!(c),
        Val::String(s) | Val::Enum(s) => json!(s),
        Val::Option(None) => Value::Null,
        Val::Option(Some(v)) => json!({"some":child(v)?}),
        Val::Tuple(items) | Val::List(items) => {
            Value::Array(items.iter().map(child).collect::<Result<_>>()?)
        }
        Val::Record(items) => Value::Object(
            items
                .iter()
                .map(|(name, v)| Ok((name.clone(), child(v)?)))
                .collect::<Result<Map<_, _>>>()?,
        ),
        Val::Result(Ok(v)) => json!({"ok":v.as_deref().map(child).transpose()?}),
        Val::Result(Err(v)) => json!({"err":v.as_deref().map(child).transpose()?}),
        Val::Variant(name, v) => json!({(name):v.as_deref().map(child).transpose()?}),
        _ => bail!("E_WIT_PROFILE: unsupported or nonfinite result"),
    })
}
