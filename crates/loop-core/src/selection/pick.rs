//! Select one explicit upstream payload delta. The adapter verifies the source
//! pins and correspondence; the destination still owns bindings and approval.
use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Input {
    original: Snapshot,
    upstream: Snapshot,
    destination: String,
    object: String,
    origin: String,
}

#[derive(Serialize)]
pub(super) struct Scope {
    authority: String,
    from: String,
    to: String,
    destination: String,
    object: String,
    origin: String,
}

impl Input {
    pub(super) fn prepare(
        self,
        local: &Snapshot,
        base: &str,
    ) -> Result<(Box<Scope>, Option<Proposal>)> {
        let Self {
            original,
            upstream,
            destination,
            object,
            origin,
        } = self;
        if !is_valid_digest(&origin) || !is_valid_digest(&destination) || !key(&object) {
            return Err(Refusal::Invalid);
        }
        if destination != base {
            return Err(Refusal::Stale {
                change: origin,
                expected: destination,
                observed: base.to_owned(),
            });
        }
        original.reverse_edges()?;
        upstream.reverse_edges()?;
        if original.authority != upstream.authority
            || upstream.authority == local.authority
            || original.policy != upstream.policy
            || original.byte_limit != upstream.byte_limit
        {
            return Err(Refusal::Changed {
                object,
                field: "upstream authority or policy",
            });
        }
        let old = original.lookup(&object)?;
        let new = upstream.lookup(&object)?;
        let target = local.lookup(&object)?;
        // Equal contracts alone cannot prove that the payload was checked with
        // the destination's actual dependencies. Check the full forward closure.
        let mut pending = vec![object.as_str()];
        let mut seen = Set::new();
        while let Some(name) = pending.pop() {
            if !seen.insert(name) {
                continue;
            }
            let a = original.lookup(name)?;
            let b = upstream.lookup(name)?;
            let c = local.lookup(name)?;
            if a.contract != b.contract
                || b.contract != c.contract
                || a.requires != b.requires
                || b.requires != c.requires
            {
                return Err(Refusal::Changed {
                    object: name.into(),
                    field: "contract or dependencies",
                });
            }
            if name != object && b.source != c.source {
                return Err(Refusal::Changed {
                    object: name.into(),
                    field: "required upstream payload",
                });
            }
            pending.extend(b.requires.keys().map(String::as_str));
        }
        let replacement = if target.source == new.source {
            None
        } else if old.source == new.source || target.source != old.source {
            return Err(Refusal::Changed {
                object,
                field: "local payload; resolve explicitly",
            });
        } else {
            Some(Proposal {
                id: replacement(base, &object, &new.source)?,
                base: destination.clone(),
                object: object.clone(),
                source: new.source.clone(),
                resolves: vec![],
            })
        };
        Ok((
            Box::new(Scope {
                from: original.generation()?,
                to: upstream.generation()?,
                authority: upstream.authority,
                destination,
                object,
                origin,
            }),
            replacement,
        ))
    }
}
