//! A review of local inputs. No lookup of connections, grants or live state.
use super::*;
use loop_cloud::{RegistryPin, registry_pins};

pub(super) use loop_core::workspace_preview::ROLLOUT as PROVIDER;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Target {
    schema: u32,
    project: String,
    connection: String,
    environment: String,
    port: u16,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Package {
    sha256: String,
    menu_sha256: String,
    releases: Vec<RegistryPin>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Review {
    target: Target,
    target_sha256: String,
    candidate: Package,
    rollback: Package,
    added: Vec<String>,
    removed: Vec<String>,
    operator_steps: [&'static str; 4],
    authorized: bool,
    cost: &'static str,
}

fn package(root: &Path, name: &str) -> Result<Package> {
    let path = root.join(format!("{name}.json"));
    let meta = fs::symlink_metadata(&path).context("E_ROLLOUT_MENU: missing selection")?;
    const LIMIT: u64 = 2 * 1024 * 1024;
    ensure!(
        meta.is_file() && meta.len() <= LIMIT,
        "E_ROLLOUT_MENU: expected regular menu up to 2 MiB"
    );
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 == meta.len(),
        "E_ROLLOUT_MENU: changed length"
    );
    let releases = registry_pins(&bytes).context("E_ROLLOUT_MENU: invalid release pins")?;
    Ok(Package {
        sha256: rehearsal::artifact(root, name).context("E_ROLLOUT_BINARY: check service files")?,
        menu_sha256: format!("{:x}", Sha256::digest(&bytes)),
        releases,
    })
}

fn difference(a: &Package, b: &Package) -> Result<Vec<String>> {
    let mut changes = vec![];
    for row in &a.releases {
        if let Some(other) = b.releases.iter().find(|r| r.release_id == row.release_id) {
            ensure!(
                row == other,
                "E_ROLLOUT_CONFLICT: release ID has inconsistent pins"
            );
        } else {
            changes.push(row.release_id.clone());
        }
    }
    Ok(changes)
}

pub(super) fn read(root: &Path) -> Result<Review> {
    let input = literal(root, "rollout.json")?.context("E_ROLLOUT_TARGET: missing rollout.json")?;
    let target: Target = serde_json::from_slice(&input)
        .map_err(|_| anyhow::anyhow!("E_ROLLOUT_TARGET: invalid descriptor"))?;
    ensure!(
        target.schema == 1
            && target.environment == "rehearsal"
            && target.connection == "local-test"
            && target.port >= 1024
            && (1..=64).contains(&target.project.len())
            && target.project.as_bytes()[0].is_ascii_lowercase()
            && target
                .project
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
        "E_ROLLOUT_TARGET: expected local-test rehearsal, project slug and unprivileged port"
    );
    let rollback = package(root, "prior")?;
    let candidate = package(root, "candidate")?;
    let added = difference(&candidate, &rollback)?;
    let removed = difference(&rollback, &candidate)?;
    ensure!(
        candidate.sha256 != rollback.sha256 || !added.is_empty() || !removed.is_empty(),
        "E_ROLLOUT_EMPTY: no binary or release set change"
    );
    Ok(Review {
        target,
        target_sha256: format!("{:x}", Sha256::digest(input)),
        candidate,
        rollback,
        added,
        removed,
        operator_steps: [
            "Verify rollback pins and current public eligibility before stopping the exclusive reader",
            "After separate approval start the pinned candidate on 127.0.0.1 with restricted storage",
            "Verify every release and denied route against the retained candidate menu",
            "On failure stop the candidate; restore and probe only a still-eligible prior selection, otherwise stay stopped",
        ],
        authorized: false,
        cost: "Local files only; no provisioning or provider requests",
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compare_frozen_inputs_without_host_grants() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let put =
            |name: &str, data: serde_json::Value| fs::write(root.join(name), data.to_string());
        put(
            "loop.tasks.json",
            json!({"version":1,"tasks":[{"id":"review","provider":PROVIDER}]}),
        )?;
        let mut target = json!({"schema":1,"project":"studio","environment":"rehearsal","connection":"local-test","port":8788});
        put("rollout.json", target.clone())?;
        let row = |id: &str| json!({"release_id":id.repeat(32),"digest":"a".repeat(64),"source":"do not print","source_sha256":format!("{:x}", Sha256::digest(b"do not print")),"revision":"b".repeat(40),"license":"MIT","target":"example"});
        let menu = |rows: Vec<serde_json::Value>| json!({"schema":1,"entries":rows});
        put("prior.json", menu(vec![row("1"), row("2")]))?;
        put("candidate.json", menu(vec![row("3"), row("2")]))?;
        fs::write(root.join("prior"), "opaque")?;
        fs::write(root.join("candidate"), "opaque")?;
        let preview = || -> Result<serde_json::Value> {
            let mut plan = Catalog::discover(root)?.plans.pop().unwrap();
            assert!(plan.bind()?.is_none());
            assert!(plan.grants.is_empty());
            plan.preview()
        };
        let p = preview()?;
        let r = &p["plan"]["rollout"];
        assert_eq!(r["added"], json!(["3".repeat(32)]));
        assert_eq!(r["removed"], json!(["1".repeat(32)]));
        assert_eq!(r["authorized"], false);
        assert!(!p.to_string().contains("do not print"));
        assert_eq!(p, preview()?);
        fs::write(root.join("candidate"), "different")?;
        assert_ne!(p["digest"], preview()?["digest"]);
        let mut conflict = row("2");
        conflict["license"] = json!("other");
        put("candidate.json", menu(vec![conflict]))?;
        assert!(
            preview()
                .unwrap_err()
                .to_string()
                .contains("E_ROLLOUT_CONFLICT")
        );
        put("candidate.json", menu(vec![row("3")]))?;
        target["environment"] = json!("production");
        put("rollout.json", target)?;
        assert!(
            preview()
                .unwrap_err()
                .to_string()
                .contains("E_ROLLOUT_TARGET")
        );
        Ok(())
    }
}
