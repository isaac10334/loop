//! One trusted local operator per private store. SQLite serializes the final
//! check, immutable decision and head advance. Provider builds compile Wasm without instantiating it.
use anyhow::{Context, Result, ensure};
use clap::{Args, Subcommand};
use loop_core::{
    json::decode_strict_json,
    selection::{self, MAX_INPUT},
    toolchain::bytes_digest,
    workspace::is_valid_digest,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::{
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

mod archive;
mod choices;
mod exchange;
mod provider;
pub mod sync;
#[cfg(test)]
mod tests;

#[derive(Args)]
pub struct Options {
    /// Dedicated local decision database, not the v1 truth store or a Cloud database.
    #[arg(long)]
    store: PathBuf,
    #[command(flatten)]
    action: Action,
}

// As in cloud::private, build this parser only when selected. Eager
// construction exhausts the Windows debug stack on unrelated CLI paths.
impl Args for Action {
    fn augment_args(cmd: clap::Command) -> clap::Command {
        cmd.subcommand_required(true)
            .arg_required_else_help(true)
            .defer(Self::augment_subcommands)
    }

    fn augment_args_for_update(cmd: clap::Command) -> clap::Command {
        cmd.defer(Self::augment_subcommands_for_update)
    }
}

#[derive(Subcommand)]
enum Action {
    /// Pull one text object into a private replica and optionally send one pinned draft for review.
    Exchange {
        #[arg(long)]
        replica: PathBuf,
        #[arg(long)]
        object: String,
        #[arg(long)]
        epoch: i64,
        #[arg(long, requires = "evidence")]
        share: Option<String>,
        #[arg(long, requires = "share")]
        evidence: Option<String>,
    },
    /// Save stdin as a private text replacement in an offline replica.
    Draft,
    /// Read local replica source, pins and private drafts.
    Inventory,
    /// Create a new authority from one validated snapshot on stdin. Never overwrites.
    Init,
    /// Create a private fork at the current generation in a new database.
    Fork {
        #[arg(long)]
        dest: PathBuf,
        #[arg(long)]
        authority: String,
    },
    /// Export the entire authorized local project and accepted history.
    Export {
        #[arg(long)]
        dest: PathBuf,
    },
    /// Reopen a pinned offline export as a fresh private database.
    Restore {
        #[arg(long)]
        archive: PathBuf,
        #[arg(long)]
        digest: String,
    },
    /// Open a WAT provider and its declared dependencies in a new directory.
    Materialize {
        #[arg(long)]
        object: String,
        #[arg(long)]
        dest: PathBuf,
    },
    /// Reopen a saved desk reference against the same store, head and epoch.
    Reopen {
        #[arg(long)]
        reference: PathBuf,
        #[arg(long)]
        dest: PathBuf,
    },
    /// Compile the selected provider to a new Wasm file outside the view.
    BuildView {
        #[arg(long)]
        view: PathBuf,
        #[arg(long)]
        output: PathBuf,
    },
    /// Rebuild the edited provider and pin a private proposal for explicit acceptance.
    ReviewView {
        #[arg(long)]
        view: PathBuf,
        #[arg(long)]
        evidence: String,
    },
    /// Read the current or a historical snapshot by generation digest.
    Show {
        #[arg(long)]
        generation: Option<String>,
    },
    /// Compare two immutable generations by digest without changing the store.
    Compare {
        #[arg(long)]
        from: String,
        #[arg(long)]
        to: String,
    },
    /// Compare every nonempty subset of up to three preview proposals without exporting source.
    Choices,
    /// Recheck a Workbench choice against the original private preview on stdin. Never accepts.
    ReviewChoice {
        #[arg(long)]
        choice: PathBuf,
        #[arg(long)]
        evidence: String,
    },
    /// Pin a preview, recheck or selective upstream pick against the current head.
    Review {
        /// SHA-256 of operator-verified evidence. A reference, not verification by Loop.
        #[arg(long)]
        evidence: String,
    },
    /// Recompute a saved replacement on the current head with new evidence.
    RecheckReview {
        #[arg(long)]
        review: String,
        #[arg(long)]
        evidence: String,
    },
    /// Review a private preview file only after its exact prerequisite was accepted.
    ReviewAfter {
        #[arg(long)]
        parent: String,
        #[arg(long)]
        request: String,
        #[arg(long)]
        file: PathBuf,
        #[arg(long)]
        evidence: String,
    },
    /// Reproduce a saved review on its original base, even after a later decision.
    ShowReview {
        #[arg(long)]
        review: String,
    },
    /// Explicitly accept one reviewed candidate. Retry with exactly the same request ID.
    Accept {
        #[arg(long)]
        review: String,
        #[arg(long)]
        request: String,
    },
    /// Fence all outstanding reviews if the current epoch still matches.
    Revoke {
        #[arg(long)]
        epoch: i64,
    },
    /// Look up the immutable outcome of a previous acceptance attempt.
    Receipt {
        #[arg(long)]
        request: String,
    },
}

const SCHEMA: &str = "
CREATE TABLE generations(id TEXT PRIMARY KEY NOT NULL, snapshot BLOB NOT NULL) STRICT;
CREATE TABLE authority(singleton INTEGER PRIMARY KEY CHECK(singleton=1), instance TEXT NOT NULL,
  head TEXT NOT NULL REFERENCES generations(id), epoch INTEGER NOT NULL CHECK(epoch>=1)) STRICT;
CREATE TABLE reviews(id TEXT PRIMARY KEY NOT NULL, base TEXT NOT NULL REFERENCES generations(id),
  epoch INTEGER NOT NULL, evidence TEXT NOT NULL, operation BLOB NOT NULL) STRICT;
CREATE TABLE decisions(request TEXT PRIMARY KEY NOT NULL, review TEXT NOT NULL REFERENCES reviews(id),
  receipt TEXT NOT NULL) STRICT;
PRAGMA user_version=1;
PRAGMA application_id=1280266067;";

fn input(reader: impl Read) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader.take(MAX_INPUT as u64 + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= MAX_INPUT, "input exceeds 2 MiB");
    Ok(bytes)
}

fn open(path: &Path, write: bool) -> Result<Connection> {
    ensure!(path.is_file(), "expected a local database file");
    let flags = if write {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    // Do not interpret URI flags, create a missing file or select an in-memory database.
    let db = Connection::open_with_flags(path.canonicalize()?, flags)?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.execute_batch(
        "PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;",
    )?;
    Ok(db)
}

fn initialize(path: &Path, bytes: &[u8]) -> Result<Value> {
    let generation = selection::snapshot_generation(bytes)?;
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let file = tempfile::NamedTempFile::new_in(dir)?;
    let mut db = open(file.path(), true)?;
    let tx = db.transaction()?;
    tx.execute_batch(SCHEMA)?;
    tx.execute(
        "INSERT INTO generations VALUES(?1,?2)",
        params![generation, bytes],
    )?;
    tx.execute(
        "INSERT INTO authority VALUES(1,lower(hex(randomblob(16))),?1,1)",
        [&generation],
    )?;
    tx.commit()?;
    drop(db);
    file.as_file().sync_all()?;
    file.persist_noclobber(path)
        .context("create a new private decision store")?;
    Ok(json!({"status":"initialized","generation":generation,"epoch":1}))
}

struct Head {
    instance: String,
    generation: String,
    epoch: i64,
}

fn head(db: &Connection) -> Result<Head> {
    ensure!(
        db.query_row("PRAGMA application_id", [], |r| r.get::<_, i64>(0))? == 1280266067
            && db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))? == 1,
        "not a supported Loop decision store"
    );
    Ok(db.query_row(
        "SELECT instance,head,epoch FROM authority WHERE singleton=1",
        [],
        |r| {
            Ok(Head {
                instance: r.get(0)?,
                generation: r.get(1)?,
                epoch: r.get(2)?,
            })
        },
    )?)
}

fn snapshot(db: &Connection, id: &str) -> Result<Value> {
    Ok(decode_strict_json(&snapshot_bytes(db, id)?)?)
}

fn snapshot_bytes(db: &Connection, id: &str) -> Result<Vec<u8>> {
    let bytes: Vec<u8> = db
        .query_row("SELECT snapshot FROM generations WHERE id=?1", [id], |r| {
            r.get(0)
        })
        .context("unknown generation")?;
    ensure!(
        selection::snapshot_generation(&bytes)? == id,
        "generation integrity failure"
    );
    Ok(bytes)
}

fn preview(
    db: &Connection,
    state: &Head,
    operation: &[u8],
    evidence: &str,
) -> Result<(String, Value)> {
    ensure!(
        is_valid_digest(evidence),
        "expected sha256: evidence reference"
    );
    let stored = decode_strict_json(operation)?;
    // The adapter wraps dependent previews so even an identical ordinary
    // review cannot erase the explicit prerequisite on replay.
    let inner;
    let (op, operation) = if stored["op"] == "after" {
        ensure!(
            stored["operation"]["op"] == "preview",
            "invalid dependent review"
        );
        inner = serde_json::to_vec(&stored["operation"])?;
        (&stored["operation"], inner.as_slice())
    } else {
        (&stored, operation)
    };
    ensure!(
        matches!(op["op"].as_str(), Some("preview" | "recheck" | "pick")),
        "review requires a preview, recheck or pick operation"
    );
    let result = selection::evaluate_stored(&snapshot_bytes(db, &state.generation)?, operation)?;
    let value: Value = serde_json::from_slice(&result)?;
    ensure!(
        value["status"] != "unchanged",
        "object already matches; no review needed"
    );
    ensure!(value["status"] == "preview", "expected preview");
    // Hash the canonical core result, not the adapter's JSON map order. The
    // reviewed evidence and instance belong to this decision, not the proposal.
    let review = bytes_digest(&serde_json::to_vec(&(
        "loop-local-review-v1",
        &state.instance,
        &state.generation,
        state.epoch,
        evidence,
        bytes_digest(&result),
    ))?);
    let review = if stored["op"] == "after" {
        bytes_digest(&serde_json::to_vec(&(
            "loop-dependent-review-v1",
            review,
            &stored["parent"],
            &stored["request"],
        ))?)
    } else {
        review
    };
    Ok((review, value))
}

fn valid_key(request: &str) -> bool {
    (1..=96).contains(&request.len())
        && request
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

fn receipt(db: &Connection, request: &str) -> Result<Option<Value>> {
    ensure!(valid_key(request), "invalid request key");
    let record: Option<String> = db
        .query_row(
            "SELECT receipt FROM decisions WHERE request=?1",
            [request],
            |r| r.get(0),
        )
        .optional()?;
    Ok(record.map(|s| serde_json::from_str(&s)).transpose()?)
}

fn saved_review(db: &Connection, review: &str) -> Result<(String, i64, String, Vec<u8>)> {
    db.query_row(
        "SELECT base,epoch,evidence,operation FROM reviews WHERE id=?1",
        [review],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )
    .context("unknown review")
}

fn accept(db: &Connection, state: &Head, review: &str, request: &str) -> Result<Value> {
    if let Some(prior) = receipt(db, request)? {
        ensure!(
            prior["review"] == review,
            "request already bound to a different review"
        );
        return Ok(prior);
    }
    let (base, epoch, evidence, operation) = saved_review(db, review)?;
    let mut result = json!({"request":request,"review":review,"base":base,"observed":state.generation,"epoch":state.epoch,"evidence":evidence});
    if epoch != state.epoch {
        result["status"] = json!("revoked");
    } else if base != state.generation {
        result["status"] = json!("stale");
    } else {
        let (id, candidate) = preview(db, state, &operation, &evidence)?;
        ensure!(id == review, "review no longer reproducible");
        let generation = candidate["generation"]
            .as_str()
            .context("missing generation")?;
        let bytes = serde_json::to_vec(&candidate["candidate"])?;
        ensure!(
            selection::snapshot_generation(&bytes)? == generation,
            "invalid candidate generation"
        );
        db.execute(
            "INSERT INTO generations VALUES(?1,?2)",
            params![generation, bytes],
        )?;
        ensure!(
            db.execute(
                "UPDATE authority SET head=?1 WHERE singleton=1 AND head=?2 AND epoch=?3",
                params![generation, base, epoch]
            )? == 1,
            "head moved"
        );
        result["status"] = json!("accepted");
        result["generation"] = json!(generation);
        result["selection"] = candidate["selection"].clone();
        result["affected"] = candidate["affected"].clone();
        if let Some(pick) = candidate.get("pick") {
            result["pick"] = pick.clone();
        }
    }
    db.execute(
        "INSERT INTO decisions VALUES(?1,?2,?3)",
        params![request, review, result.to_string()],
    )?;
    Ok(result)
}

fn save_review(
    tx: &Connection,
    state: &Head,
    input_bytes: &[u8],
    evidence: &str,
    choice: Option<&choices::Choice>,
) -> Result<Value> {
    let (review, candidate) = preview(tx, state, input_bytes, evidence)?;
    if let Some(choice) = choice {
        ensure!(
            candidate["selection"] == choice.selection
                && candidate["generation"] == choice.generation,
            "choice does not match the reproduced selection and generation"
        );
    }
    tx.execute(
        "INSERT INTO reviews VALUES(?1,?2,?3,?4,?5) ON CONFLICT(id) DO NOTHING",
        params![review, state.generation, state.epoch, evidence, input_bytes],
    )?;
    Ok(
        json!({"status":"review","review":review,"base":state.generation,"epoch":state.epoch,"evidence":evidence,"preview":candidate}),
    )
}

fn recheck(db: &Connection, state: &Head, review: &str, evidence: &str) -> Result<Value> {
    let (base, epoch, old_evidence, operation) = saved_review(db, review)?;
    ensure!(epoch == state.epoch, "review fenced");
    let original = Head {
        instance: state.instance.clone(),
        generation: base,
        epoch,
    };
    let (id, prior) = preview(db, &original, &operation, &old_evidence)?;
    ensure!(id == review, "review no longer reproducible");
    let mut op = decode_strict_json(&operation)?;
    match op["op"].as_str() {
        Some("preview") => {
            op["op"] = json!("recheck");
            op["original"] = snapshot(db, &original.generation)?;
        }
        Some("recheck") => (),
        Some("after") => {
            return Ok(json!({"status":"quarantined","original_review":review,
            "head":state.generation,"reason":"exact_parent_required"}));
        }
        _ => anyhow::bail!("only closed replacement previews can be rechecked"),
    }
    match save_review(db, state, &serde_json::to_vec(&op)?, evidence, None) {
        Err(error) if error.is::<selection::Refusal>() => {
            let reason = error.downcast::<selection::Refusal>()?;
            Ok(
                json!({"status":"quarantined","original_review":review,"head":state.generation,"affected":prior["affected"],"reason":reason}),
            )
        }
        result => result,
    }
}

fn run(path: &Path, action: Action, input_bytes: &[u8]) -> Result<Value> {
    match &action {
        Action::Draft => return exchange::draft(path, input_bytes),
        Action::Inventory => return exchange::inventory(path),
        Action::Exchange {
            replica,
            object,
            epoch,
            share,
            evidence,
        } => {
            return exchange::exchange(
                path,
                replica,
                object,
                *epoch,
                share.as_deref(),
                evidence.as_deref(),
            );
        }
        _ => (),
    }
    if matches!(action, Action::Init) {
        return initialize(path, input_bytes);
    }
    if let Action::Restore { archive, digest } = &action {
        return archive::restore(path, archive, digest);
    }
    let choice = if let Action::ReviewChoice { choice, .. } = &action {
        Some(choices::load(choice)?)
    } else {
        None
    };
    let write = !matches!(
        action,
        Action::Fork { .. }
            | Action::Export { .. }
            | Action::Materialize { .. }
            | Action::Reopen { .. }
            | Action::BuildView { .. }
            | Action::Choices
            | Action::Show { .. }
            | Action::Compare { .. }
            | Action::Receipt { .. }
            | Action::ShowReview { .. }
    );
    let mut db = open(path, write)?;
    let tx = db.transaction_with_behavior(if write {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    })?;
    let state = head(&tx)?;
    let response = match action {
        Action::Draft
        | Action::Inventory
        | Action::Exchange { .. }
        | Action::Init
        | Action::Restore { .. } => unreachable!(),
        Action::ReviewView { view, evidence } => {
            let (original, operation) = provider::proposal(&tx, &state, &view)?;
            let saved = save_review(&tx, &original, &operation, &evidence, None)?;
            let mut result = if original.generation == state.generation {
                saved
            } else {
                recheck(&tx, &state, saved["review"].as_str().unwrap(), &evidence)?
            };
            // Keep private source behind show-review.
            if let Some(preview) = result.get_mut("preview") {
                preview.as_object_mut().unwrap().remove("candidate");
            }
            result
        }
        Action::RecheckReview { review, evidence } => recheck(&tx, &state, &review, &evidence)?,
        Action::ReviewAfter {
            parent,
            request,
            file,
            evidence,
        } => {
            let prior = sync::prerequisite(&tx, &state, request.clone(), parent.clone())?;
            let (_, epoch, _, _) = saved_review(&tx, &parent)?;
            if prior["status"] != "accepted" || epoch != state.epoch {
                json!({"status":"quarantined","parent":parent,"request":request,"head":state.generation,
                    "reason":if epoch!=state.epoch {json!("fenced")}else{prior["reason"].clone()}})
            } else {
                let operation = decode_strict_json(&input(std::fs::File::open(file)?)?)?;
                ensure!(
                    operation["op"] == "preview",
                    "expected an exact-base preview"
                );
                let bound =
                    json!({"op":"after","parent":parent,"request":request,"operation":operation});
                save_review(&tx, &state, &serde_json::to_vec(&bound)?, &evidence, None)?
            }
        }
        Action::Fork { dest, authority } => archive::fork(&tx, &state, &dest, &authority)?,
        Action::Export { dest } => archive::export(&tx, &state, &dest)?,
        Action::Materialize { object, dest } => provider::materialize(&tx, &state, &object, &dest)?,
        Action::Reopen { reference, dest } => {
            let object = provider::read_reference(&state, &reference)?;
            provider::materialize(&tx, &state, &object, &dest)?
        }
        Action::BuildView { view, output } => provider::build(&tx, &state, &view, &output)?,

        Action::Show { generation } => {
            let id = generation.as_deref().unwrap_or(&state.generation);
            json!({"status":"snapshot","upstream":archive::upstream(&tx)?,"head":state.generation,"epoch":state.epoch,"generation":id,"snapshot":snapshot(&tx,id)?})
        }
        Action::Compare { from, to } => {
            let original = snapshot_bytes(&tx, &from)?;
            let current = snapshot_bytes(&tx, &to)?;
            decode_strict_json(&selection::compare_snapshots(&original, &current)?)?
        }
        Action::Choices => choices::report(&tx, &state, input_bytes)?,
        Action::Review { evidence } | Action::ReviewChoice { evidence, .. } => {
            let selected;
            let input_bytes = if let Some(choice) = &choice {
                selected = choices::selected(&state, input_bytes, choice)?;
                &selected[..]
            } else {
                input_bytes
            };
            ensure!(
                decode_strict_json(input_bytes)?["op"] != "after",
                "use review-after to verify the prerequisite"
            );
            save_review(&tx, &state, input_bytes, &evidence, choice.as_ref())?
        }
        Action::ShowReview { review } => {
            let (base, epoch, evidence, operation) = saved_review(&tx, &review)?;
            let original = Head {
                instance: state.instance,
                generation: base,
                epoch,
            };
            let (id, candidate) = preview(&tx, &original, &operation, &evidence)?;
            ensure!(id == review, "review no longer reproducible");
            json!({"status":"recorded","review":review,"base":original.generation,
                "epoch":epoch,"evidence":evidence,"operation":decode_strict_json(&operation)?,
                "preview":candidate,"head":state.generation,"current_epoch":state.epoch})
        }
        Action::Accept { review, request } => accept(&tx, &state, &review, &request)?,
        Action::Revoke { epoch } => {
            ensure!(
                tx.execute(
                    "UPDATE authority SET epoch=epoch+1 WHERE singleton=1 AND epoch=?1",
                    [epoch]
                )? == 1,
                "stale epoch"
            );
            json!({"status":"fenced","head":state.generation,"epoch":epoch+1})
        }
        Action::Receipt { request } => {
            receipt(&tx, &request)?.context("no decision recorded; retry the original request")?
        }
    };
    tx.commit()?;
    Ok(response)
}

pub fn execute(options: Options) -> Result<()> {
    // Never hold a write lock while waiting for stdin or a reviewer's decision.
    let bytes = if matches!(
        options.action,
        Action::Draft
            | Action::Init
            | Action::Choices
            | Action::ReviewChoice { .. }
            | Action::Review { .. }
    ) {
        input(std::io::stdin().lock())?
    } else {
        Vec::new()
    };
    let submitting = matches!(options.action, Action::Accept { .. });
    let response = run(&options.store, options.action, &bytes)?;
    println!("{response}");
    ensure!(
        (!submitting || response["status"] == "accepted") && response["status"] != "quarantined",
        "not accepted; inspect the decision and review again"
    );
    Ok(())
}
