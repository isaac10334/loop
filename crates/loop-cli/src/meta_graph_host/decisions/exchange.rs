//! Trusted local files. Only the decision store can issue reviews or accept.
//! A replica pins one text object starting at enrollment, never earlier history.
use super::*;
use std::collections::{BTreeMap, BTreeSet};

const SCHEMA: &str = "
PRAGMA application_id=1280266068;
PRAGMA user_version=1;
CREATE TABLE scope(singleton INTEGER PRIMARY KEY CHECK(singleton=1), instance TEXT NOT NULL,
 epoch INTEGER NOT NULL, object TEXT NOT NULL, anchor TEXT NOT NULL) STRICT;
CREATE TABLE blobs(id TEXT PRIMARY KEY, source TEXT NOT NULL) STRICT;
CREATE TABLE pins(generation TEXT PRIMARY KEY, blob TEXT NOT NULL, predecessor TEXT) STRICT;
CREATE TABLE cursor(singleton INTEGER PRIMARY KEY CHECK(singleton=1), generation TEXT NOT NULL REFERENCES pins) STRICT;
CREATE TABLE drafts(id TEXT PRIMARY KEY, base TEXT NOT NULL REFERENCES pins, source TEXT NOT NULL,
 status TEXT NOT NULL, review TEXT) STRICT;
CREATE TABLE attempts(draft TEXT NOT NULL REFERENCES drafts, evidence TEXT NOT NULL, review TEXT NOT NULL,
 PRIMARY KEY(draft,evidence)) STRICT;";

fn check(db: &Connection) -> Result<()> {
    ensure!(
        db.query_row("PRAGMA application_id", [], |r| r.get::<_, i64>(0))? == 1280266068
            && db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))? == 1,
        "expected a local replica"
    );
    Ok(())
}

fn current(db: &Connection) -> Result<(String, String)> {
    check(db)?;
    let (generation,id,source):(String,String,String)=db.query_row(
        "SELECT generation,blob,source FROM cursor JOIN pins USING(generation) JOIN blobs ON blobs.id=pins.blob",[],
        |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).context("incomplete replica; reconnect")?;
    ensure!(
        bytes_digest(source.as_bytes()) == id,
        "damaged payload; reconnect"
    );
    Ok((generation, source))
}

fn draft_id(base: &str, object: &str, source: &str) -> Result<String> {
    Ok(bytes_digest(&serde_json::to_vec(&(
        "loop-text-draft-v1",
        base,
        object,
        source,
    ))?))
}

pub(super) fn draft(path: &Path, bytes: &[u8]) -> Result<Value> {
    let mut db = open(path, true)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (base, _) = current(&tx)?;
    let object: String = tx.query_row("SELECT object FROM scope", [], |r| r.get(0))?;
    let source = std::str::from_utf8(bytes)?;
    let id = draft_id(&base, &object, source)?;
    tx.execute(
        "INSERT INTO drafts VALUES(?1,?2,?3,'private',NULL) ON CONFLICT(id) DO NOTHING",
        params![id, base, source],
    )?;
    tx.commit()?;
    Ok(json!({"draft":id,"base":base}))
}

pub(super) fn inventory(path: &Path) -> Result<Value> {
    let mut db = open(path, false)?;
    let tx = db.transaction()?;
    let (head, source) = current(&tx)?;
    let object: String = tx.query_row("SELECT object FROM scope", [], |r| r.get(0))?;
    let mut pins = Vec::new();
    let mut decisions = Vec::new();
    let mut query =
        tx.prepare("SELECT generation,blob,predecessor FROM pins ORDER BY generation")?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let generation: String = row.get(0)?;
        let blob: String = row.get(1)?;
        let base: Option<String> = row.get(2)?;
        decisions.push(json!({"generation":generation,"base":base,"blob":blob}));
        pins.push(generation);
    }
    let drafts=tx.prepare("SELECT id,base,source,status,review FROM drafts ORDER BY id")?
        .query_map([],|r|Ok(json!({"draft":r.get::<_,String>(0)?,"base":r.get::<_,String>(1)?,
            "source":r.get::<_,String>(2)?,"status":r.get::<_,String>(3)?,"review":r.get::<_,Option<String>>(4)?})))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(
        json!({"object":object,"head":head,"source":source,"pins":pins,"records":decisions,"drafts":drafts}),
    )
}

// Derive order from accepted predecessors, never arrival order, request keys or SQLite rowids.
fn pull(writer: &Connection, state: &Head, local: &Connection, object: &str) -> Result<usize> {
    let anchor: String = local
        .query_row(
            "SELECT anchor FROM scope WHERE instance=?1 AND epoch=?2 AND object=?3",
            params![state.instance, state.epoch, object],
            |r| r.get(0),
        )
        .context("foreign or fenced replica")?;
    let mut parents = writer
        .prepare(
            "SELECT json_extract(receipt,'$.generation'),json_extract(receipt,'$.base')
        FROM decisions WHERE json_extract(receipt,'$.status')='accepted'",
        )?
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
    let cursor: Option<String> = local
        .query_row("SELECT generation FROM cursor", [], |r| r.get(0))
        .optional()?;
    let mut chain = vec![state.generation.clone()];
    while chain.last() != Some(&anchor) {
        let previous = parents
            .remove(chain.last().unwrap())
            .context("missing accepted predecessor")?;
        chain.push(previous);
    }
    chain.reverse();
    let known = chain.iter().collect::<BTreeSet<_>>();
    let retained = local
        .prepare("SELECT generation FROM pins")?
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<BTreeSet<_>>>()?;
    ensure!(
        retained.iter().all(|id| known.contains(id)),
        "writer history diverged"
    );

    // Lost cursor or a gap in the retained prefix requires a resnapshot.
    let start = cursor
        .as_ref()
        .and_then(|c| chain.iter().position(|id| id == c))
        .filter(|i| chain[..=*i].iter().all(|id| retained.contains(id)))
        .map_or(0, |i| i + 1);
    let mut transferred = 0;
    let mut repairs = BTreeSet::new();
    let mut query =
        local.prepare("SELECT generation,blob,source FROM pins LEFT JOIN blobs ON blob=id")?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let source: Option<String> = row.get(2)?;
        let digest: String = row.get(1)?;
        if source.is_none_or(|text| bytes_digest(text.as_bytes()) != digest) {
            repairs.insert(row.get::<_, String>(0)?);
        }
    }
    for (index, id) in chain.iter().enumerate() {
        if index < start && !repairs.contains(id) {
            continue;
        }
        let predecessor = index.checked_sub(1).map(|i| &chain[i]);
        let value = snapshot(writer, id)?;
        let source = value["objects"][object]["source"]
            .as_str()
            .context("selected text unavailable")?;
        let blob = bytes_digest(source.as_bytes());
        transferred += local.execute(
            "INSERT INTO blobs VALUES(?1,?2) ON CONFLICT(id) DO UPDATE SET source=excluded.source WHERE source<>excluded.source",
            params![blob, source],
        )?;
        local.execute(
            "INSERT INTO pins VALUES(?1,?2,?3) ON CONFLICT(generation) DO NOTHING",
            params![id, blob, predecessor],
        )?;
        ensure!(local.query_row("SELECT EXISTS(SELECT 1 FROM pins JOIN blobs ON blob=id WHERE generation=?1 AND blob=?2 AND source=?3 AND predecessor IS ?4)",
            params![id,blob,source,predecessor],|r|r.get::<_,bool>(0))?,"pin integrity failure");
    }
    local.execute(
        "INSERT OR REPLACE INTO cursor VALUES(1,?1)",
        [&state.generation],
    )?;
    current(local)?;
    Ok(transferred)
}

fn operation(
    writer: &Connection,
    state: &Head,
    object: &str,
    base: &str,
    source: &str,
) -> Result<Vec<u8>> {
    let bytes = snapshot_bytes(writer, base)?;
    let op = json!({"op":"propose","object":object,"source":source});
    let proposed = selection::evaluate_stored(&bytes, &serde_json::to_vec(&op)?)?;
    let proposal = decode_strict_json(&proposed)?;
    let mut preview = json!({"op":"preview","proposals":[proposal["proposal"]]});
    if base != state.generation {
        preview["op"] = json!("recheck");
        preview["original"] = decode_strict_json(&bytes)?;
    }
    Ok(serde_json::to_vec(&preview)?)
}

// Recompute only already shared tips. A moved review needs fresh operator
// evidence, even when the original edit still commutes with the new head.
fn refresh(writer: &Connection, state: &Head, local: &Connection, object: &str) -> Result<()> {
    let mut query = local
        .prepare("SELECT id,base,source,review FROM drafts WHERE status IN ('review','stale')")?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let (id, base, source, review): (String, String, String, String) =
            (row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?);
        let accepted:bool=writer.query_row("SELECT EXISTS(SELECT 1 FROM decisions WHERE review=?1 AND json_extract(receipt,'$.status')='accepted')",
            [&review],|r|r.get(0))?;
        let status = if accepted {
            "accepted"
        } else if saved_review(writer, &review)?.0 == state.generation {
            continue;
        } else {
            let op = operation(writer, state, object, &base, &source)?;
            match selection::evaluate_stored(&snapshot_bytes(writer, &state.generation)?, &op) {
                Ok(_) => "stale",
                Err(_) => "conflict",
            }
        };
        local.execute(
            "UPDATE drafts SET status=?1 WHERE id=?2",
            params![status, id],
        )?;
    }
    Ok(())
}

fn send(
    writer: &Connection,
    state: &Head,
    local: &Connection,
    object: &str,
    id: &str,
    evidence: &str,
) -> Result<Value> {
    ensure!(is_valid_digest(evidence), "expected evidence digest");
    let (base, source, status, prior): (String, String, String, Option<String>) = local
        .query_row(
            "SELECT base,source,status,review FROM drafts WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .context("unknown draft")?;
    ensure!(draft_id(&base, object, &source)? == id, "damaged draft");
    if status == "accepted" || status == "conflict" {
        return Ok(json!({"status":status,"review":prior}));
    }
    // A delayed retry can arrive after several disjoint commits and rechecks.
    // Never attach previously submitted evidence to a different candidate.
    if let Some(review) = local
        .query_row(
            "SELECT review FROM attempts WHERE draft=?1 AND evidence=?2",
            params![id, evidence],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        let replay = if prior.as_ref() == Some(&review) {
            status.as_str()
        } else {
            "stale"
        };
        return Ok(json!({"status":replay,"review":review}));
    }
    ensure!(
        status != "review",
        "pending review already bound to other evidence"
    );
    let op = operation(writer, state, object, &base, &source)?;
    let result = match save_review(writer, state, &op, evidence, None) {
        Ok(value) => {
            local.execute(
                "INSERT INTO attempts VALUES(?1,?2,?3)",
                params![id, evidence, value["review"].as_str()],
            )?;
            json!({"status":"review","review":value["review"]})
        }
        Err(error) if error.is::<selection::Refusal>() => json!({"status":"conflict"}),
        Err(error) => return Err(error),
    };
    local.execute(
        "UPDATE drafts SET status=?1,review=?2 WHERE id=?3",
        params![result["status"].as_str(), result["review"].as_str(), id],
    )?;
    Ok(result)
}

pub(super) fn exchange(
    path: &Path,
    replica: &Path,
    object: &str,
    epoch: i64,
    share: Option<&str>,
    evidence: Option<&str>,
) -> Result<Value> {
    let mut db = open(path, true)?;
    let writer = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let state = head(&writer)?;
    ensure!(state.epoch == epoch, "fenced exchange");
    let new = if replica.exists() {
        None
    } else {
        Some(archive::temporary(replica)?)
    };
    let mut peer = open(new.as_ref().map_or(replica, |f| f.path()), true)?;
    let local = peer.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if new.is_some() {
        local.execute_batch(SCHEMA)?;
        local.execute(
            "INSERT INTO scope VALUES(1,?1,?2,?3,?4)",
            params![state.instance, epoch, object, state.generation],
        )?;
    }
    check(&local)?;
    let transferred = pull(&writer, &state, &local, object)?;
    refresh(&writer, &state, &local, object)?;
    let mut outcome = if let Some(id) = share {
        send(
            &writer,
            &state,
            &local,
            object,
            id,
            evidence.context("missing evidence")?,
        )?
    } else {
        json!({"status":"synced"})
    };
    outcome["head"] = json!(state.generation);
    outcome["transferred"] = json!(transferred);
    // A lost local commit can only strand a reproducible review, never an acceptance.
    writer.commit()?;
    local.commit()?;
    drop(peer);
    if let Some(file) = new {
        file.persist_noclobber(replica)?;
    }
    Ok(outcome)
}
