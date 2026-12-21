use super::super::{
    Command, Session,
    resources::{Compiled, Pass},
};
use super::{Field, Source};
use anyhow::{Context, Result, ensure};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::Arc,
};

/// A private generation ticket ties this draft to one live device and edit.
/// A newer edit supersedes outstanding drafts, even if the new edit fails.
pub struct Edit {
    ticket: Arc<()>,
    pub field: Field,
    pub roots: BTreeMap<u32, Source>,
}

/// Shader indices, not pipeline indices. A linked module whose text didn't
/// change needs neither a device build nor a cache lookup.
#[derive(Debug, Default)]
pub struct Change {
    pub linked: Vec<u32>,
    pub rebuilt: Vec<u32>,
    pub reused: Vec<u32>,
}

// wgpu handles are ref-counted. Never copy resident data or move a pass between
// sessions: its bind group captures the resources of this exact Session.
struct Variant {
    index: u32,
    wgsl: String,
    passes: Vec<(usize, Pass)>,
}

fn retain(pass: &Pass) -> Pass {
    Pass {
        group: pass.group.clone(),
        pipeline: match &pass.pipeline {
            Compiled::Compute(p) => Compiled::Compute(p.clone()),
            Compiled::Render(p, depth) => Compiled::Render(p.clone(), *depth),
        },
    }
}

impl Variant {
    fn snapshot(session: &Session, index: u32) -> Self {
        let wgsl = session.program.shaders[index as usize].clone();
        let passes = session
            .program
            .pipelines
            .iter()
            .enumerate()
            .filter(|(_, p)| p.shader() == index as usize)
            .map(|(i, _)| (i, retain(&session.passes[i])))
            .collect();
        Self {
            index,
            wgsl,
            passes,
        }
    }
    fn install(&self, session: &mut Session) {
        session.shader_generation = Default::default();
        session.program.shaders[self.index as usize].clone_from(&self.wgsl);
        for (i, pass) in &self.passes {
            session.passes[*i] = retain(pass);
        }
    }
}

/// Owns a session and its bounded inactive variants. The session's resource
/// layout never changes. Submit parameter writes directly, not via an edit.
/// On device loss discard this owner and attach a fresh session: old drafts
/// cannot be committed to the replacement. No speculative frame is submitted.
pub struct Live {
    session: Session,
    field: Field,
    roots: BTreeMap<u32, Source>,
    ticket: Arc<()>,
    capacity: usize,
    cache: VecDeque<Variant>,
}

impl Live {
    /// Attach to the exact linked sources of a reviewed Session. A root maps to
    /// a shader index, not an entry-point name. Nonparticipating shaders remain
    /// untouched. Retain 0..=8 inactive modules across all roots, oldest out first.
    pub fn attach(
        session: Session,
        field: Field,
        roots: BTreeMap<u32, Source>,
        capacity: usize,
    ) -> Result<Self> {
        ensure!(
            capacity <= 8 && !roots.is_empty(),
            "invalid variant capacity or empty root set"
        );
        for (&index, root) in &roots {
            let expected = session
                .program
                .shaders
                .get(index as usize)
                .context("unknown shader index")?;
            ensure!(
                field.link(root)?.wgsl() == expected,
                "{}: shader {index} does not match session",
                root.label
            );
        }
        Ok(Self {
            session,
            field,
            roots,
            capacity,
            cache: VecDeque::new(),
            ticket: Arc::new(()),
        })
    }

    pub fn session(&self) -> &Session {
        &self.session
    }
    pub fn cached(&self) -> usize {
        self.cache.len()
    }
    pub fn submit(&mut self, commands: &[Command]) -> Result<()> {
        self.session.submit(commands)
    }
    pub fn read_rgba8(&mut self) -> Result<Vec<u8>> {
        self.session.read_rgba8()
    }
    pub fn into_session(self) -> Session {
        self.session
    }

    pub fn edit(&mut self) -> Edit {
        self.ticket = Arc::new(());
        Edit {
            ticket: self.ticket.clone(),
            field: self.field.clone(),
            roots: self.roots.clone(),
        }
    }

    /// Link only changed transitive closures. Stage all replacements under one
    /// exclusive borrow; if any device build fails, restore every affected pass,
    /// source and counter before returning. Cached variants are exact-source keyed.
    pub fn apply(&mut self, edit: Edit) -> Result<Change> {
        ensure!(Arc::ptr_eq(&self.ticket, &edit.ticket), "stale shader edit");
        ensure!(
            edit.roots.keys().eq(self.roots.keys()),
            "cannot change shader indices"
        );
        let mut change = Change::default();
        let mut next = Vec::new();
        for (&index, root) in &edit.roots {
            if self.roots[&index] == *root
                && self
                    .field
                    .dependencies(root)?
                    .iter()
                    .all(|name| self.field.slots.get(name) == edit.field.slots.get(name))
            {
                continue;
            }
            let linked = edit.field.link(root)?;
            change.linked.push(index);
            let old = &self.session.program.shaders[index as usize];
            if *old != linked.wgsl {
                next.push((index, linked.wgsl));
            }
        }
        // Shrinking first avoids a transient violation of the combined WGSL cap.
        let mut total: usize = self.session.program.shaders.iter().map(String::len).sum();
        for (index, wgsl) in &next {
            total = total - self.session.program.shaders[*index as usize].len() + wgsl.len();
        }
        ensure!(total <= 1 << 20, "combined WGSL exceeds limit");
        next.sort_by_key(|(i, s)| s.len() > self.session.program.shaders[*i as usize].len());
        let before = self.session.stats;
        let mut prior = Vec::new();
        for (index, source) in next {
            prior.push(Variant::snapshot(&self.session, index));
            if let Some(hit) = self
                .cache
                .iter()
                .find(|v| v.index == index && v.wgsl == source)
            {
                hit.install(&mut self.session);
                change.reused.push(index);
            } else if let Err(e) = self.session.replace_shader(index, &source) {
                for v in prior {
                    v.install(&mut self.session);
                }
                self.session.stats = before;
                return Err(e.context(format!("{}: shader {index}", edit.roots[&index].label)));
            } else {
                change.rebuilt.push(index);
            }
        }
        self.cache
            .retain(|v| v.wgsl != self.session.program.shaders[v.index as usize]);
        for v in prior {
            self.cache.push_back(v);
            if self.cache.len() > self.capacity {
                self.cache.pop_front();
            }
        }
        self.field = edit.field;
        self.roots = edit.roots;
        Ok(change)
    }
}
