//! Application-side linking of reviewed WGSL functions and hot replacement of
//! their dependent pipelines. The generated source remains ordinary WGSL.
//!
//! Slot identifiers are real WGSL function names, not text substitutions. Supply
//! one source unit per binding and declare its dependencies. Linking includes
//! the transitive closure of the entry's imports, not the entire field. Pin all
//! inputs before linking; Naga validation establishes neither trust nor GPU cost.

use anyhow::{Context, Result, bail, ensure};
use std::collections::{BTreeMap, BTreeSet};

mod live;
pub use live::{Change, Edit, Live};

/// Value types supported at a function slot boundary, independent of argument names.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Value {
    F32,
    I32,
    U32,
    Bool,
    Vec2f,
    Vec3f,
    Vec4f,
}

impl Value {
    fn matches(self, ty: &naga::TypeInner) -> bool {
        use naga::{Scalar, TypeInner, VectorSize};
        match self {
            Self::F32 => *ty == TypeInner::Scalar(Scalar::F32),
            Self::I32 => *ty == TypeInner::Scalar(Scalar::I32),
            Self::U32 => *ty == TypeInner::Scalar(Scalar::U32),
            Self::Bool => *ty == TypeInner::Scalar(Scalar::BOOL),
            Self::Vec2f | Self::Vec3f | Self::Vec4f => {
                let size = match self {
                    Self::Vec2f => VectorSize::Bi,
                    Self::Vec3f => VectorSize::Tri,
                    _ => VectorSize::Quad,
                };
                *ty == TypeInner::Vector {
                    size,
                    scalar: Scalar::F32,
                }
            }
        }
    }
}

/// A labeled unit of complete WGSL declarations. Imports are slot identifiers,
/// not filesystem paths. Multiple roots can share the same bound functions.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Source {
    pub label: String,
    pub wgsl: String,
    pub imports: Vec<String>,
}
impl Source {
    pub fn new(label: &str, wgsl: &str, imports: &[&str]) -> Self {
        Self {
            label: label.into(),
            wgsl: wgsl.into(),
            imports: imports.iter().map(|s| (*s).into()).collect(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Slot {
    arguments: Vec<Value>,
    result: Value,
    source: Option<Source>,
}

/// Partial bindings are allowed: only slots reachable from a linked root are
/// required. A field has at most 64 slots and each linked module at most 1 MiB.
#[derive(Clone, Default, Debug)]
pub struct Field {
    slots: BTreeMap<String, Slot>,
}

impl Field {
    pub fn declare(&mut self, name: &str, arguments: &[Value], result: Value) -> Result<()> {
        ensure!(
            (1..=128).contains(&name.len())
                && !name.as_bytes()[0].is_ascii_digit()
                && name.bytes().all(|c| c == b'_' || c.is_ascii_alphanumeric()),
            "invalid slot name"
        );
        ensure!(
            self.slots.len() < 64 && arguments.len() <= 32,
            "slot or argument count exceeded"
        );
        ensure!(!self.slots.contains_key(name), "duplicate slot {name}");
        self.slots.insert(
            name.into(),
            Slot {
                arguments: arguments.to_vec(),
                result,
                source: None,
            },
        );
        Ok(())
    }

    /// Set or replace a provider. Signature and syntax checking is deferred until
    /// linking so a draft may contain unresolved transitive dependencies.
    pub fn bind(&mut self, name: &str, source: Source) -> Result<()> {
        self.slots
            .get_mut(name)
            .with_context(|| format!("undeclared slot {name}"))?
            .source = Some(source);
        Ok(())
    }

    fn visit(
        &self,
        unit: &Source,
        active: &mut BTreeSet<String>,
        done: &mut BTreeSet<String>,
    ) -> Result<()> {
        ensure!(unit.imports.len() <= 64, "{}: too many imports", unit.label);
        for name in &unit.imports {
            if done.contains(name) {
                continue;
            }
            let slot = self
                .slots
                .get(name)
                .with_context(|| format!("{}: undeclared slot {name}", unit.label))?;
            ensure!(
                active.insert(name.clone()),
                "{}: dependency cycle at {name}",
                unit.label
            );
            if let Some(source) = &slot.source {
                self.visit(source, active, done)?;
            }
            active.remove(name);
            done.insert(name.clone());
        }
        Ok(())
    }

    fn dependencies(&self, root: &Source) -> Result<BTreeSet<String>> {
        let mut done = BTreeSet::new();
        self.visit(root, &mut BTreeSet::new(), &mut done)?;
        Ok(done)
    }

    /// Unfilled reachable slots, in deterministic order, without synthesizing
    /// dummy implementations or touching a device.
    pub fn missing(&self, root: &Source) -> Result<Vec<String>> {
        Ok(self
            .dependencies(root)?
            .into_iter()
            .filter(|n| self.slots[n].source.is_none())
            .collect())
    }

    /// Emit one self-contained WGSL module. Declarations can be forward
    /// referenced in WGSL. Canonical slot order is independent of binding order.
    pub fn link(&self, root: &Source) -> Result<Linked> {
        let names = self.dependencies(root)?;
        let mut output = Linked {
            wgsl: String::new(),
            units: Vec::new(),
        };
        for name in &names {
            let source = self.slots[name]
                .source
                .as_ref()
                .with_context(|| format!("{}: unbound slot {name}", root.label))?;
            output.append(source)?;
        }
        output.append(root)?;
        let module = naga::front::wgsl::parse_str(&output.wgsl).map_err(|e| {
            let location = e
                .location(&output.wgsl)
                .map(|loc| output.location(loc.offset as usize))
                .unwrap_or_else(|| root.label.clone());
            anyhow::anyhow!("{location}: {}", e.message())
        })?;
        for (id, name) in names.iter().enumerate() {
            let slot = &self.slots[name];
            let Some((handle, function)) = module
                .functions
                .iter()
                .find(|(_, f)| f.name.as_ref() == Some(name))
            else {
                bail!("{}: missing function {name}", output.units[id].1);
            };
            let range = module
                .functions
                .get_span(handle)
                .to_range()
                .context("missing WGSL function span")?;
            ensure!(
                range.start >= output.units[id].0 && range.end <= output.units[id + 1].0,
                "{}: function {name} is not defined by its provider",
                output.units[id].1
            );
            ensure!(
                function.arguments.len() == slot.arguments.len()
                    && function
                        .arguments
                        .iter()
                        .zip(&slot.arguments)
                        .all(|(a, t)| t.matches(&module.types[a.ty].inner))
                    && function
                        .result
                        .as_ref()
                        .is_some_and(|r| slot.result.matches(&module.types[r.ty].inner)),
                "{}: slot {name} expected {:?} -> {:?}",
                output.location(range.start),
                slot.arguments,
                slot.result
            );
        }
        let mut validator = naga::valid::Validator::new(
            naga::valid::ValidationFlags::all(),
            naga::valid::Capabilities::default(),
        );
        if let Err(e) = validator.validate(&module) {
            let location = e
                .location(&output.wgsl)
                .map(|loc| output.location(loc.offset as usize))
                .unwrap_or_else(|| root.label.clone());
            bail!("{location}: {:#}", anyhow::Error::new(e));
        }
        Ok(output)
    }
}

/// Standalone source plus source offsets for mapping downstream diagnostics.
#[derive(Debug)]
pub struct Linked {
    wgsl: String,
    units: Vec<(usize, String)>,
}
impl Linked {
    fn append(&mut self, unit: &Source) -> Result<()> {
        ensure!(
            unit.wgsl.len() < (1 << 20) - self.wgsl.len(),
            "{}: WGSL size exceeded",
            unit.label
        );
        self.units.push((self.wgsl.len(), unit.label.clone()));
        self.wgsl.push_str(&unit.wgsl);
        self.wgsl.push('\n');
        Ok(())
    }
    pub fn wgsl(&self) -> &str {
        &self.wgsl
    }

    /// One-based authored line and UTF-8 byte column for a linked byte offset.
    pub fn location(&self, offset: usize) -> String {
        let offset = offset.min(self.wgsl.len());
        let i = self.units.partition_point(|(start, _)| *start <= offset) - 1;
        let (start, label) = &self.units[i];
        let prefix = &self.wgsl.as_bytes()[*start..offset];
        let line = prefix.iter().filter(|&&b| b == b'\n').count() + 1;
        let column = prefix
            .iter()
            .rposition(|&b| b == b'\n')
            .map_or(offset - *start + 1, |i| prefix.len() - i);
        format!("{label}:{line}:{column}")
    }
}
