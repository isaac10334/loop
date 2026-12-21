//! JSON spelling for synchronous WIT values. Use WIT field names, not Rust
//! identifiers. Round finite floats to their declared width; never drop fields.
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Map, Value, json};
use wasmtime::component::{
    Val,
    types::{ComponentFunc, Type},
};

const MAX_NODES: usize = 65_536;
const MAX_DEPTH: usize = 32;
pub(super) use loop_host::transfer::{TRANSFER_BYTES, check_trap_imports, transfer_limit};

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
