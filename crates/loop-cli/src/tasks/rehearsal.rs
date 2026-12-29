//! Read a local, completed SQLite canary transcript. Consistency isn't attestation.
use super::*;
use serde_json::Value;

pub(super) use loop_core::workspace_preview::REHEARSAL as PROVIDER;
const LIMIT: u64 = 128 * 1024 * 1024;

#[cfg(test)]
mod tests;

pub(super) fn artifact(root: &Path, name: &str) -> Result<String> {
    let path = root.join(name);
    let meta = fs::symlink_metadata(&path)?;
    ensure!(
        meta.is_file() && (1..=LIMIT).contains(&meta.len()),
        "E_REHEARSAL_FILE: expected a nonempty regular artifact up to 128 MiB"
    );
    let mut hash = Sha256::new();
    let n = std::io::copy(&mut fs::File::open(path)?.take(LIMIT + 1), &mut hash)?;
    ensure!(n == meta.len(), "E_REHEARSAL_FILE: changed length");
    Ok(format!("{:x}", hash.finalize()))
}

fn hex(value: &Value, width: usize) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == width
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn releases_valid(releases: &Value) -> bool {
    let Some(rows) = releases.as_object() else {
        return false;
    };
    let mut ids = std::collections::BTreeSet::new();
    let mut digests = std::collections::BTreeSet::new();
    let mut visibility = std::collections::BTreeSet::new();
    rows.len() == 2
        && rows.iter().all(|(name, r)| {
            let v = r["visibility"].as_str().unwrap_or_default();
            (1..=64).contains(&name.len())
                && name
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                && r.as_object().is_some_and(|o| o.len() == 3)
                && hex(&r["digest"], 64)
                && hex(&r["release_id"], 32)
                && ids.insert(r["release_id"].as_str())
                && digests.insert(r["digest"].as_str())
                && matches!(v, "public" | "private")
                && visibility.insert(v)
        })
}

fn inspect(bytes: &[u8], old: &str, new: &str) -> Option<Value> {
    let text = std::str::from_utf8(bytes).ok()?.strip_suffix('\n')?;
    let mut lines = text.split('\n');
    let mut prior = Value::Null;
    let mut ms = 0;
    let mut backup = Value::Null;
    let mut releases = Value::Null;
    let mut history = Vec::new();
    for (seq, op) in [
        "installed",
        "bootstrapped",
        "canary-refused",
        "rollback",
        "local-promotion",
        "fresh-directory",
        "cleaned",
    ]
    .into_iter()
    .enumerate()
    {
        let line = lines.next()?;
        let mut row: Value = serde_json::from_str(line).ok()?;
        row.sort_all_objects();
        // Reject duplicates, unsorted keys and alternate wire encodings before hashing.
        if serde_json::to_string(&row).ok()? != line || row["ms"].as_u64()? < ms {
            return None;
        }
        ms = row["ms"].as_u64()?;
        let id = row.as_object_mut()?.remove("id")?;
        let mut fields = match op {
            "installed" if old != new => json!({"old":old,"new":new}),
            "bootstrapped" if hex(&row["backup"], 64) && releases_valid(&row["releases"]) => {
                backup = row["backup"].clone();
                releases = row["releases"].clone();
                json!({"backup":backup,"releases":releases,"schemaVersion":3})
            }
            "canary-refused" => json!({"digest":new,"health":200,"blob":422}),
            "rollback" => json!({"digest":old,"backup":backup,"verified":backup}),
            "local-promotion" | "fresh-directory" => json!({"digest":new,"verified":backup}),
            "cleaned" => json!({"processes":5,"active":0}),
            _ => return None,
        };
        fields.as_object_mut()?.extend(
            json!({"schema":1,"seq":seq,"ms":ms,"op":op,"prior":prior})
                .as_object()?
                .clone(),
        );
        let hash = Sha256::digest(serde_json::to_vec(&row).ok()?);
        if row != fields || id != format!("{hash:x}") {
            return None;
        }
        history.push(json!({"op":op,"ms":ms}));
        prior = id;
    }
    lines.next().is_none().then(|| {
        json!({
            "head": prior, "candidate": new, "rollback": old, "snapshot": backup,
            "releases": releases, "history": history, "profile": "sqlite-local-cas",
            "attested": false, "effects": []
        })
    })
}

pub(super) fn read(root: &Path) -> Result<Value> {
    let bytes =
        literal(root, "events.jsonl")?.context("E_REHEARSAL_INPUT: missing events.jsonl")?;
    let old = artifact(root, "prior").context("E_REHEARSAL_INPUT: prior")?;
    let new = artifact(root, "candidate").context("E_REHEARSAL_INPUT: candidate")?;
    inspect(&bytes, &old, &new)
        .context("E_REHEARSAL_INVALID: check event chain, recovery and artifact identities")
}
