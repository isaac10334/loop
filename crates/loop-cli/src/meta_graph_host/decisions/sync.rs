//! Read each local authority independently. No notifications, writes or activation.
use super::*;
use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    process::{Command, Stdio},
};

#[derive(Args)]
pub struct Options {
    /// Trusted local Git metadata directory (bare repository or .git directory).
    #[arg(long)]
    pub(super) git_dir: PathBuf,
    /// Expected Loop authority and trusted local database, e.g. fork=objects.db.
    #[arg(long, required = true)]
    pub(super) store: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    format: String,
    git: Branch,
    stores: BTreeMap<String, Target>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Branch {
    branch: String,
    before: String,
    after: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Target {
    request: String,
    review: String,
    generation: String,
}

fn oid(s: &str) -> bool {
    matches!(s.len(), 40 | 64)
        && s.bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        && s.bytes().any(|c| c != b'0')
}

fn observe_git(dir: &Path, pin: &Branch) -> Result<Value> {
    // Git for Windows rejects the verbatim drive prefix added by canonicalize.
    let dir = std::path::absolute(dir)?;
    ensure!(dir.is_dir(), "not a Git directory");
    let read = |args: &[&str]| -> Result<String> {
        let mut command = Command::new("git");
        for (key, _) in std::env::vars_os() {
            if key
                .to_string_lossy()
                .to_ascii_uppercase()
                .starts_with("GIT_")
            {
                command.env_remove(key);
            }
        }
        let output = command
            .arg("--git-dir")
            .arg(&dir)
            .args([
                "--no-replace-objects",
                "--no-lazy-fetch",
                "--no-optional-locks",
            ])
            .args(args)
            .env("GIT_ALLOW_PROTOCOL", "")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()?;
        ensure!(output.status.success(), "Git read failed");
        Ok(String::from_utf8(output.stdout)?.trim().to_owned())
    };
    let reference = format!("refs/heads/{}", pin.branch);
    let observed = read(&["show-ref", "--verify", "--hash", &reference])?;
    ensure!(
        oid(&observed) && read(&["cat-file", "-t", &observed])? == "commit",
        "invalid Git head"
    );
    let (status, reason) = if observed == pin.after {
        ("accepted", "target_head")
    } else if observed == pin.before {
        ("pending", "base_head")
    } else {
        ("rejected", "different_head")
    };
    Ok(json!({"status":status,"reason":reason,"observed":observed}))
}

fn observe_store(path: &Path, name: &str, pin: &Target) -> Result<Value> {
    let mut db = open(path, false)?;
    let tx = db.transaction()?;
    let state = head(&tx)?;
    let current = snapshot(&tx, &state.generation)?;
    if current["authority"] != name {
        return Ok(json!({"status":"unknown","reason":"wrong_authority"}));
    }
    observe_decision(&tx, &state, pin)
}

pub(super) fn prerequisite(
    db: &Connection,
    state: &Head,
    request: String,
    review: String,
) -> Result<Value> {
    let pin = Target {
        request,
        review,
        generation: state.generation.clone(),
    };
    observe_decision(db, state, &pin)
}

fn observe_decision(db: &Connection, state: &Head, pin: &Target) -> Result<Value> {
    let report = |status: &str, reason: &str| json!({"status":status,"reason":reason,"observed":state.generation});
    let prior = receipt(db, &pin.request)?;
    if let Some(record) = &prior {
        if record["request"] != pin.request || record["review"] != pin.review {
            return Ok(report("rejected", "request_conflict"));
        }
        if matches!(record["status"].as_str(), Some("stale" | "revoked")) {
            return Ok(report("rejected", "decision_refused"));
        }
    }
    // A head alone never confirms delivery. Rebuild the original review, even
    // after an epoch fence, before relying on its immutable acceptance receipt.
    let (base, epoch, evidence, operation) = saved_review(db, &pin.review)?;
    let original = Head {
        instance: state.instance.clone(),
        generation: base,
        epoch,
    };
    let (id, candidate) = preview(db, &original, &operation, &evidence)?;
    ensure!(id == pin.review, "review integrity failure");
    if candidate["generation"] != pin.generation {
        return Ok(report("rejected", "candidate_mismatch"));
    }
    let Some(record) = prior else {
        return Ok(
            if state.epoch != epoch || state.generation != original.generation {
                report("rejected", "review_obsolete")
            } else {
                report("pending", "no_decision")
            },
        );
    };
    ensure!(
        record["status"] == "accepted"
            && record["generation"] == pin.generation
            && record["base"] == original.generation
            && record["observed"] == original.generation
            && record["epoch"] == epoch
            && record["evidence"] == evidence
            && record["selection"] == candidate["selection"]
            && record["affected"] == candidate["affected"]
            && record.get("pick") == candidate.get("pick"),
        "receipt integrity failure"
    );
    Ok(if state.generation == pin.generation {
        report("accepted", "receipt_and_head")
    } else {
        report("rejected", "head_advanced")
    })
}

pub(super) fn reconcile(options: Options, bytes: &[u8]) -> Result<Value> {
    let value = decode_strict_json(bytes)?;
    let binding = bytes_digest(&serde_json::to_vec(&value)?);
    let plan: Plan = serde_json::from_value(value)?;
    let git = &plan.git;
    ensure!(
        plan.format == "loop-sync-status-v1"
            && (1..=16).contains(&plan.stores.len())
            && valid_key(&git.branch)
            && oid(&git.before)
            && oid(&git.after)
            && git.before.len() == git.after.len()
            && git.before != git.after,
        "invalid synchronization plan"
    );
    let mut paths = BTreeMap::new();
    let mut seen = BTreeSet::new();
    for item in &options.store {
        let (name, path) = item.split_once('=').context("expected authority=path")?;
        let target = plan.stores.get(name).context("unexpected authority")?;
        ensure!(
            valid_key(name)
                && valid_key(&target.request)
                && is_valid_digest(&target.review)
                && is_valid_digest(&target.generation)
                && !path.is_empty()
                && seen.insert(path)
                && paths.insert(name, Path::new(path)).is_none(),
            "invalid or duplicate target"
        );
    }
    ensure!(paths.len() == plan.stores.len(), "missing authority");
    let unknown = |_: anyhow::Error| json!({"status":"unknown","reason":"unavailable_or_invalid"});
    let mut stores = BTreeMap::new();
    for (name, path) in paths {
        stores.insert(
            name,
            observe_store(path, name, &plan.stores[name]).unwrap_or_else(unknown),
        );
    }
    let git = observe_git(&options.git_dir, git).unwrap_or_else(unknown);
    let confirmed =
        git["status"] == "accepted" && stores.values().all(|s| s["status"] == "accepted");
    Ok(json!({"plan":binding,"confirmed":confirmed,"git":git,"stores":stores}))
}

#[test]
fn git_probe_checks_a_real_local_ref_without_advancing_it() {
    let tmp = tempfile::tempdir().unwrap();
    let git = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(tmp.path())
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("HOME", tmp.path())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_ALLOW_PROTOCOL", "")
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    };
    git(&["init", "--template=", "--initial-branch=main"]);
    let commit = |msg: &str| {
        git(&[
            "-c",
            "user.name=Local",
            "-c",
            "user.email=local@example.invalid",
            "commit",
            "--allow-empty",
            "-m",
            msg,
        ]);
        git(&["rev-parse", "HEAD"])
    };
    let before = commit("base");
    let after = commit("next");
    let dir = tmp.path().join(".git");
    let pin = Branch {
        branch: "main".into(),
        before,
        after,
    };
    assert_eq!(observe_git(&dir, &pin).unwrap()["status"], "accepted");
    assert_eq!(git(&["rev-parse", "HEAD"]), pin.after);
    commit("concurrent");
    assert_eq!(observe_git(&dir, &pin).unwrap()["status"], "rejected");
}

pub fn execute(options: Options) -> Result<()> {
    let result = input(std::io::stdin().lock())
        .and_then(|bytes| reconcile(options, &bytes))
        .inspect_err(|_| {
            println!(
                "{}",
                json!({"confirmed":false,"reason":"invalid_plan_or_bindings"})
            )
        })?;
    println!("{result}");
    ensure!(
        result["confirmed"] == true,
        "pins not confirmed; inspect each authority before proceeding"
    );
    Ok(())
}
