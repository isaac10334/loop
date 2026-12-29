//! Whole-project transfer for a trusted local operator. Only accepted generations
//! cross this boundary. A new store always gets a fresh instance and empty reviews.
use super::*;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fs::File, io::Write};

const LIMIT: usize = 64 * 1024 * 1024;
const FORMAT: &str = "loop-project-history-v1";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct History {
    format: String,
    head: String,
    revisions: Vec<Revision>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Revision {
    generation: String,
    base: Option<String>,
    snapshot: Value,
}

fn has_lineage(db: &Connection) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='lineage')",
        [],
        |row| row.get(0),
    )?)
}

pub(super) fn upstream(db: &Connection) -> Result<Option<String>> {
    if !has_lineage(db)? {
        return Ok(None);
    }
    Ok(db
        .query_row(
            "SELECT base FROM lineage WHERE fork ORDER BY position DESC LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()?)
}

// Native decisions carry the predecessor. Imported revisions have no local
// approval, so their predecessor is stored separately.
fn history(db: &Connection, state: &Head) -> Result<History> {
    let mut parents = BTreeMap::<String, Option<String>>::new();
    if has_lineage(db)? {
        let mut query = db.prepare("SELECT generation,base FROM lineage")?;
        for row in query.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))? {
            let (id, base) = row?;
            parents.insert(id, base);
        }
    }
    let mut query = db.prepare("SELECT receipt FROM decisions")?;
    for row in query.query_map([], |row| row.get::<_, String>(0))? {
        let receipt = decode_strict_json(row?.as_bytes())?;
        if receipt["status"] == "accepted" {
            let id = receipt["generation"]
                .as_str()
                .context("missing generation")?;
            let base = receipt["base"].as_str().context("missing base")?;
            ensure!(
                parents.insert(id.into(), Some(base.into())).is_none(),
                "duplicate generation"
            );
        }
    }
    let mut revisions = Vec::new();
    let mut current = Some(state.generation.clone());
    let mut size = 0;
    while let Some(generation) = current {
        let bytes = snapshot_bytes(db, &generation)?;
        size += bytes.len();
        ensure!(size <= LIMIT, "project history exceeds 64 MiB");
        current = parents.remove(&generation).flatten();
        revisions.push(Revision {
            generation,
            base: current.clone(),
            snapshot: decode_strict_json(&bytes)?,
        });
    }
    let count: usize = db.query_row("SELECT count(*) FROM generations", [], |row| row.get(0))?;
    ensure!(
        parents.is_empty() && revisions.len() == count,
        "incomplete project history"
    );
    revisions.reverse();
    Ok(History {
        format: FORMAT.into(),
        head: state.generation.clone(),
        revisions,
    })
}

// Reconstruct payload edits through the same engine. A fork changes only the
// authority. Replaying a review would also disclose unselected upstream source.
fn verify_step(previous: &Revision, next: &Revision) -> Result<bool> {
    ensure!(
        next.base.as_ref() == Some(&previous.generation),
        "missing project base"
    );
    if previous.snapshot["authority"] != next.snapshot["authority"] {
        let mut fork = previous.snapshot.clone();
        fork["authority"] = next.snapshot["authority"].clone();
        ensure!(fork == next.snapshot, "fork changed content");
        return Ok(true);
    }
    let bytes = serde_json::to_vec(&previous.snapshot)?;
    let mut proposals = Vec::new();
    for (key, object) in next.snapshot["objects"]
        .as_object()
        .context("missing objects")?
    {
        // The first preview normalizes absent parents to null even for untouched objects.
        // A replacement advances its parent even if the source bytes are identical.
        let old = &previous.snapshot["objects"][key];
        if old["parent"] != object["parent"] || old["source"] != object["source"] {
            let op = json!({"op":"propose","object":key,"source":object["source"]});
            let output = selection::evaluate_stored(&bytes, &serde_json::to_vec(&op)?)?;
            proposals.push(decode_strict_json(&output)?["proposal"].take());
        }
    }
    let op = json!({"op":"preview","proposals":proposals});
    let output = selection::evaluate_stored(&bytes, &serde_json::to_vec(&op)?)?;
    ensure!(
        decode_strict_json(&output)?["generation"] == next.generation,
        "invalid edit lineage"
    );
    Ok(false)
}

pub(super) fn temporary(dest: &Path) -> Result<tempfile::NamedTempFile> {
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    Ok(tempfile::NamedTempFile::new_in(parent)?)
}

fn install(dest: &Path, project: History) -> Result<Value> {
    ensure!(
        project.format == FORMAT
            && project
                .revisions
                .last()
                .is_some_and(|r| r.generation == project.head),
        "invalid project head"
    );
    let file = temporary(dest)?;
    let mut db = open(file.path(), true)?;
    let tx = db.transaction()?;
    tx.execute_batch(SCHEMA)?;
    tx.execute_batch("CREATE TABLE lineage(position INTEGER PRIMARY KEY, generation TEXT UNIQUE NOT NULL REFERENCES generations(id), base TEXT REFERENCES generations(id), fork INTEGER NOT NULL) STRICT;")?;
    let mut previous = None;
    for revision in &project.revisions {
        let bytes = serde_json::to_vec(&revision.snapshot)?;
        ensure!(
            selection::snapshot_generation(&bytes)? == revision.generation,
            "generation integrity failure"
        );
        let fork = match previous {
            Some(prior) => verify_step(prior, revision)?,
            None => {
                ensure!(revision.base.is_none(), "missing initial generation");
                false
            }
        };
        tx.execute(
            "INSERT INTO generations VALUES(?1,?2)",
            params![revision.generation, bytes],
        )?;
        tx.execute(
            "INSERT INTO lineage(generation,base,fork) VALUES(?1,?2,?3)",
            params![revision.generation, revision.base, fork],
        )?;
        previous = Some(revision);
    }
    tx.execute(
        "INSERT INTO authority VALUES(1,lower(hex(randomblob(16))),?1,1)",
        [&project.head],
    )?;
    let base = upstream(&tx)?;
    tx.commit()?;
    drop(db);
    file.as_file().sync_all()?;
    file.persist_noclobber(dest)?;
    Ok(
        json!({"generation":project.head,"upstream":base,"generations":project.revisions.len(),"epoch":1}),
    )
}

pub(super) fn fork(db: &Connection, state: &Head, dest: &Path, authority: &str) -> Result<Value> {
    let mut project = history(db, state)?;
    ensure!(
        project
            .revisions
            .iter()
            .all(|r| r.snapshot["authority"] != authority),
        "fork needs a distinct authority"
    );
    let mut snapshot = snapshot(db, &state.generation)?;
    snapshot["authority"] = json!(authority);
    project.head = selection::snapshot_generation(&serde_json::to_vec(&snapshot)?)?;
    project.revisions.push(Revision {
        generation: project.head.clone(),
        base: Some(state.generation.clone()),
        snapshot,
    });
    let mut result = install(dest, project)?;
    result["status"] = json!("forked");
    Ok(result)
}

pub(super) fn export(db: &Connection, state: &Head, dest: &Path) -> Result<Value> {
    let project = history(db, state)?;
    for pair in project.revisions.windows(2) {
        verify_step(&pair[0], &pair[1])?;
    }
    let bytes = serde_json::to_vec(&project)?;
    ensure!(bytes.len() <= LIMIT, "project history exceeds 64 MiB");
    let mut file = temporary(dest)?;
    file.write_all(&bytes)?;
    file.as_file().sync_all()?;
    file.persist_noclobber(dest)?;
    Ok(
        json!({"status":"exported","generation":state.generation,"upstream":upstream(db)?,"generations":project.revisions.len(),"digest":bytes_digest(&bytes)}),
    )
}

pub(super) fn restore(path: &Path, archive: &Path, digest: &str) -> Result<Value> {
    let mut bytes = Vec::new();
    File::open(archive)?
        .take(LIMIT as u64 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= LIMIT && bytes_digest(&bytes) == digest,
        "project archive integrity failure"
    );
    let mut result = install(path, serde_json::from_value(decode_strict_json(&bytes)?)?)?;
    result["status"] = json!("restored");
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn edit(path: &Path, source: &str) -> String {
        let db = open(path, false).unwrap();
        let before = head(&db).unwrap();
        let op = json!({"op":"propose","object":"provider","source":source});
        let proposed = selection::evaluate_stored(
            &snapshot_bytes(&db, &before.generation).unwrap(),
            op.to_string().as_bytes(),
        )
        .unwrap();
        let operation = json!({"op":"preview","proposals":[decode_strict_json(&proposed).unwrap()["proposal"]]});
        let review = run(
            path,
            Action::Review {
                evidence: bytes_digest(b"checks"),
            },
            operation.to_string().as_bytes(),
        )
        .unwrap();
        let id = review["review"].as_str().unwrap().to_owned();
        let accepted = run(
            path,
            Action::Accept {
                review: id.clone(),
                request: source.into(),
            },
            &[],
        )
        .unwrap();
        assert_eq!(accepted["status"], "accepted");
        id
    }

    #[test]
    fn offline_fork_replays_accepted_history_only_and_can_export_again() {
        let dir = tempfile::tempdir().unwrap();
        let native = dir.path().join("native.db");
        let local = dir.path().join("local.db");
        let archive = dir.path().join("project.json");
        let initial = json!({"authority":"native","policy":bytes_digest(b"policy"),"byte_limit":100,
            "objects":{"provider":{"source":"initial","contract":bytes_digest(b"text"),"requires":{}}}});
        let root = initialize(&native, initial.to_string().as_bytes()).unwrap();
        edit(&native, "upstream");
        let db = open(&native, false).unwrap();
        let state = head(&db).unwrap();
        assert!(fork(&db, &state, &local, "native").is_err());
        let created = fork(&db, &state, &local, "local").unwrap();
        assert_eq!(created["upstream"], state.generation);
        drop(db);
        let prior = edit(&local, "private");
        let db = open(&local, false).unwrap();
        let saved = head(&db).unwrap();
        let bundle = export(&db, &saved, &archive).unwrap();
        assert_eq!(bundle["generations"], 4);
        assert!(export(&db, &saved, &archive).is_err());
        drop(db);
        fs::remove_file(native).unwrap();
        fs::remove_file(local).unwrap();

        let offline = tempfile::tempdir().unwrap();
        let target = offline.path().join("restored.db");
        let pin = bundle["digest"].as_str().unwrap();
        let copy = offline.path().join("project.json");
        fs::copy(&archive, &copy).unwrap();
        drop(dir);
        assert!(restore(&target, &copy, &bytes_digest(b"wrong")).is_err());
        let mut broken = decode_strict_json(&fs::read(&copy).unwrap()).unwrap();
        broken["revisions"].as_array_mut().unwrap().remove(1);
        let damaged = offline.path().join("broken.json");
        let bytes = serde_json::to_vec(&broken).unwrap();
        fs::write(&damaged, &bytes).unwrap();
        assert!(restore(&target, &damaged, &bytes_digest(&bytes)).is_err());
        assert!(!target.exists());
        let restored = restore(&target, &copy, pin).unwrap();
        assert_eq!(restored["upstream"], state.generation);
        let db = open(&target, false).unwrap();
        let fresh = head(&db).unwrap();
        assert_ne!(fresh.instance, saved.instance);
        assert_eq!(fresh.generation, saved.generation);
        assert!(saved_review(&db, &prior).is_err());
        assert!(receipt(&db, "private").unwrap().is_none());
        assert_eq!(
            snapshot(&db, root["generation"].as_str().unwrap()).unwrap(),
            initial
        );
        assert_eq!(
            snapshot(&db, &state.generation).unwrap()["objects"]["provider"]["source"],
            "upstream"
        );
        assert_eq!(
            snapshot(&db, &fresh.generation).unwrap()["objects"]["provider"]["source"],
            "private"
        );
        assert_eq!(
            export(&db, &fresh, &offline.path().join("again.json")).unwrap(),
            bundle
        );
        drop(db);
        edit(&target, "continued");
        let db = open(&target, false).unwrap();
        let next = export(&db, &head(&db).unwrap(), &offline.path().join("next.json")).unwrap();
        assert_eq!(next["generations"], 5);
        assert_eq!(next["upstream"], state.generation);
    }
}
