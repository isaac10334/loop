use super::*;
use serde::{Deserialize, Serialize};
use std::env;

const POLICY: &str = "rust-metadata-pr-v1";
const REPO: &str = "isaac10334/loop";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Scope {
    policy: String,
    repository: String,
    head_repository: String,
    workflow: String,
    revision: String,
    run: String,
    attempt: String,
}

impl Scope {
    fn current() -> Result<Self> {
        Ok(Self {
            policy: POLICY.into(),
            repository: env::var("GITHUB_REPOSITORY")?,
            head_repository: env::var("HEAD_REPOSITORY")?,
            workflow: env::var("GITHUB_WORKFLOW_REF")?,
            revision: env::var("GITHUB_SHA")?,
            run: env::var("GITHUB_RUN_ID")?,
            attempt: env::var("GITHUB_RUN_ATTEMPT")?,
        })
    }

    fn check(&self) -> Result<()> {
        ensure!(
            self.repository == REPO
                && self.head_repository == REPO
                && self
                    .workflow
                    .starts_with("isaac10334/loop/.github/workflows/task-reuse.yml@refs/pull/")
                && self.workflow.ends_with("/merge")
                && self.policy == POLICY,
            "E_CI_DOMAIN"
        );
        Ok(())
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    scope: Scope,
    task: TaskReceipt,
    reads: BTreeSet<String>,
}

// Only the successful producer job's explicit needs output can vouch for
// the record. Neither the artifact name nor a digest inside it is trusted.
fn authenticate(scope: &Scope, raw: &[u8], expected: &str) -> Result<Record> {
    scope.check()?;
    ensure!(bytes_digest(raw) == expected, "E_CI_PRODUCER");
    let record: Record = serde_json::from_slice(raw)?;
    ensure!(record.scope == *scope, "E_CI_SCOPE");
    let task = &record.task;
    ensure!(
        !task.cache_hit
            && !task.cancelled
            && task.exit_code == 0
            && task.outputs.len() == 1
            && task.outputs.contains_key(OUTPUT),
        "E_CI_RESULT"
    );
    Ok(record)
}

#[test]
#[ignore = "run in a separate Actions job with an explicit role and rustup sysroot"]
fn runner() -> Result<()> {
    with_rust(|action| {
        let source = project()?;
        let dest = tempfile::tempdir()?;
        let before = SPAWNS.get();
        let start = Instant::now();
        let role = env::var("LOOP_ROLE")?;
        if role == "cold" {
            let mut files = source.files;
            files.insert(
                "src/nested/leaf.rs".into(),
                "compile_error!(\"cold-regression\");".into(),
            );
            let broken = create_source_snapshot(files, vec![])?;
            let error = action
                .run(&broken, "a", dest.path(), &mut None)
                .unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains("E_RUST_FAILED: error: cold-regression"),
                "{error}"
            );
            assert!(!dest.path().join(OUTPUT).exists());
            assert_eq!(SPAWNS.get() - before, 1);
            eprintln!(
                "cold: caught cold-regression, 1 rustc, {:?}",
                start.elapsed()
            );
            return Ok(());
        }
        let scope = Scope::current()?;
        scope.check()?;
        let dir = std::path::PathBuf::from(env::var("RUNNER_TEMP")?).join("metadata");
        let manifest = dir.join("receipt.json");
        let output = dir.join(OUTPUT);
        let mut previous = match role.as_str() {
            "produce" => None,
            "consume" => {
                let raw = crate::profile::read(&manifest, 65536)?;
                let record = authenticate(&scope, &raw, &env::var("PRODUCER_RECEIPT")?)?;
                let mut blob = NamedTempFile::new()?;
                blob.write_all(&crate::profile::read(&output, 16 * 1024 * 1024)?)?;
                Some(LocalResult {
                    task: record.task,
                    reads: record.reads,
                    blob,
                })
            }
            _ => anyhow::bail!("E_CI_ROLE"),
        };
        let hit = previous.is_some();
        let receipt = action.run(&source, "a", dest.path(), &mut previous)?;
        let count = SPAWNS.get() - before;
        assert_eq!(count, usize::from(!hit));
        assert_eq!(receipt.tasks[0].cache_hit, hit);
        let result = previous.unwrap();
        assert_eq!(result.reads, source.files.keys().cloned().collect());
        eprintln!(
            "{role}: {count} rustc, {:?}, key {}, output {}",
            start.elapsed(),
            result.task.cache_key,
            result.task.outputs[OUTPUT]
        );
        if !hit {
            fs::create_dir(&dir)?;
            fs::copy(dest.path().join(OUTPUT), output)?;
            let raw = serde_json::to_vec(&Record {
                scope,
                task: result.task,
                reads: result.reads,
            })?;
            fs::write(manifest, &raw)?;
            writeln!(
                fs::OpenOptions::new()
                    .append(true)
                    .open(env::var("GITHUB_OUTPUT")?)?,
                "receipt={}",
                bytes_digest(&raw)
            )?;
        }
        Ok(())
    })
}

#[test]
fn reject_foreign_forged_stale_and_failed_results() -> Result<()> {
    let scope = Scope {
        policy: POLICY.into(),
        repository: REPO.into(),
        head_repository: REPO.into(),
        workflow: format!("{REPO}/.github/workflows/task-reuse.yml@refs/pull/1/merge"),
        revision: "revision".into(),
        run: "1".into(),
        attempt: "1".into(),
    };
    let mut record = Record {
        scope: scope.clone(),
        reads: BTreeSet::new(),
        task: TaskReceipt {
            task_id: "metadata".into(),
            tool_id: "rustc".into(),
            tool_pin_digest: bytes_digest(b"pin"),
            cache_key: bytes_digest(b"key"),
            cache_hit: false,
            exit_code: 0,
            cancelled: false,
            stdout_sha256: bytes_digest(b""),
            stderr_sha256: bytes_digest(b""),
            outputs: BTreeMap::from([(OUTPUT.into(), bytes_digest(b"good"))]),
        },
    };
    let raw = serde_json::to_vec(&record)?;
    let expected = bytes_digest(&raw);
    authenticate(&scope, &raw, &expected)?;
    let fork = Scope {
        head_repository: "fork/loop".into(),
        ..scope.clone()
    };
    record.scope = fork.clone();
    let signed = |context: &Scope, candidate: &Record| -> Result<Record> {
        let bytes = serde_json::to_vec(candidate)?;
        authenticate(context, &bytes, &bytes_digest(&bytes))
    };
    assert!(signed(&fork, &record).is_err());
    assert!(signed(&scope, &record).is_err());
    record.scope = scope.clone();
    record.scope.policy = "expired".into();
    assert!(signed(&scope, &record).is_err());
    record.scope = scope.clone();
    record.scope.attempt = "2".into();
    assert!(signed(&scope, &record).is_err());
    record.scope = scope.clone();
    record
        .task
        .outputs
        .insert(OUTPUT.into(), bytes_digest(b"forged"));
    assert!(authenticate(&scope, &serde_json::to_vec(&record)?, &expected).is_err());
    record.task.exit_code = 1;
    assert!(signed(&scope, &record).is_err());
    Ok(())
}
