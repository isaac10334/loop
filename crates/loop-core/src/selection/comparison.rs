//! Read-only impact across two independently valid graphs. A witness edge points
//! toward a changed object, never across generations or inferred file identities.
use super::*;
use std::collections::VecDeque;

#[derive(Serialize)]
pub(super) struct Report {
    from: String,
    to: String,
    global: Vec<&'static str>,
    changes: Map<String, Vec<&'static str>>,
    affected: Set<String>,
    before_via: Map<String, String>,
    after_via: Map<String, String>,
}

fn witnesses(
    edges: &Map<String, Set<String>>,
    changes: &Map<String, Vec<&'static str>>,
) -> Map<String, String> {
    let mut queue: VecDeque<_> = changes.keys().cloned().collect();
    let mut via = Map::new();
    while let Some(name) = queue.pop_front() {
        for consumer in edges.get(&name).into_iter().flatten() {
            if !changes.contains_key(consumer) && !via.contains_key(consumer) {
                via.insert(consumer.clone(), name.clone());
                queue.push_back(consumer.clone());
            }
        }
    }
    via
}

pub(super) fn compare(
    original: &Snapshot,
    current: &Snapshot,
    after: &Map<String, Set<String>>,
    to: String,
) -> Result<Outcome> {
    let before = original.reverse_edges()?;
    let mut global = Vec::new();
    if original.authority != current.authority {
        global.push("authority");
    }
    if original.policy != current.policy {
        global.push("policy");
    }
    if original.byte_limit != current.byte_limit {
        global.push("byte_limit");
    }
    let keys: Set<_> = original
        .objects
        .keys()
        .chain(current.objects.keys())
        .cloned()
        .collect();
    let mut changes = Map::new();
    for key in &keys {
        let fields = match (original.objects.get(key), current.objects.get(key)) {
            (None, Some(_)) => vec!["added"],
            (Some(_), None) => vec!["removed"],
            (Some(a), Some(b)) => [
                (a.source != b.source, "source"),
                (a.parent != b.parent, "parent"),
                (a.contract != b.contract, "contract"),
                (a.requires != b.requires, "requires"),
            ]
            .into_iter()
            .filter_map(|(changed, field)| changed.then_some(field))
            .collect(),
            (None, None) => return Err(Refusal::Invalid),
        };
        if !fields.is_empty() {
            changes.insert(key.clone(), fields);
        }
    }
    let before_via = witnesses(&before, &changes);
    let after_via = witnesses(after, &changes);
    let affected = if global.is_empty() {
        changes
            .keys()
            .chain(before_via.keys())
            .chain(after_via.keys())
            .cloned()
            .collect()
    } else {
        keys
    };
    Ok(Outcome::Comparison(Report {
        from: original.generation()?,
        to,
        global,
        changes,
        affected,
        before_via,
        after_via,
    }))
}

/// Compare two independently bounded snapshots without exporting source text.
/// A change in authority, policy or budget widens impact to both complete sets.
/// This reports differences, not ancestry, permission or a validated migration.
pub fn compare_snapshots(original: &[u8], current: &[u8]) -> Result<Vec<u8>> {
    let outcome = Request {
        format: FORMAT.to_owned(),
        snapshot: decode(current)?,
        operation: Operation::Compare {
            original: decode(original)?,
        },
    }
    .evaluate()?;
    serde_json::to_vec(&outcome).map_err(|_| Refusal::Invalid)
}
