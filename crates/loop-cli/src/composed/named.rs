//! Local operator consent. The user account and its private data directory are
//! trusted; checksums detect drift, not forgery by other same-user programs.
use super::*;
use crate::trust::{regular, user_dir};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, io::Read};

#[cfg(windows)]
mod stage;

#[derive(clap::Subcommand)]
pub enum Action {
    /// Preview or run one trusted frozen Cargo build into a separate staged profile.
    #[cfg(windows)]
    Stage(stage::Build),
    /// Show the complete launch scope and approval digest without executing.
    Preview(Request),
    /// Save that exact scope under a new name. Never executes the application.
    Approve {
        #[command(flatten)]
        request: Request,
        #[arg(long)]
        approve: String,
    },
    /// Print the stored scope even when the original application is unavailable.
    Inspect { name: String },
    /// Remove consent. Active input and development sessions check for revocation.
    Revoke { name: String },
    /// Preview or authorize WGSL edits or a staged root Component for this session.
    #[cfg(windows)]
    Develop {
        name: String,
        #[arg(long)]
        approve_dev: Option<String>,
        /// Watch a staged profile instead of WGSL. Only the root hash may vary.
        #[arg(long, requires = "state_tag")]
        staged_profile: Option<PathBuf>,
        /// Explicit eight-byte alphanumeric development checkpoint protocol.
        #[arg(long, requires = "staged_profile")]
        state_tag: Option<String>,
    },
    /// Run the same approved scope with explicit local state transfer.
    Replay {
        name: String,
        /// Create a new, uniquely named response in the operator directory.
        #[arg(long)]
        save: bool,
        /// Read only this explicitly chosen application response.
        #[arg(long)]
        restore: Option<PathBuf>,
    },
}

#[derive(clap::Args, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    name: String,
    profile: PathBuf,
    /// Select headless instead of desktop. Cannot be changed during replay.
    #[arg(long)]
    headless: bool,
    #[arg(long)]
    gpu_for: Option<String>,
    /// Permit this desktop importer to request pointer capture on a fresh click.
    #[arg(long, requires = "gpu_for", conflicts_with = "headless")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pointer_for: Option<String>,
    /// Permit this desktop importer to read controller input while focused.
    #[arg(long, requires = "gpu_for", conflicts_with = "headless")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    controllers_for: Option<String>,
    /// Exact integer lookup grant, NODE:KEY=VALUE. Stored locally in clear text.
    #[arg(long)]
    lookup: Vec<String>,
    /// Limit the approved run to this many frames.
    #[arg(long,value_parser=clap::value_parser!(u32).range(1..=100000))]
    frames: Option<u32>,
}

impl Request {
    fn grants(&self) -> Result<Grants> {
        ensure!(
            self.pointer_for.is_none() || (!self.headless && self.gpu_for.is_some()),
            "E_POINTER_TARGET: require a desktop GPU profile"
        );
        ensure!(
            self.controllers_for.is_none() || (!self.headless && self.gpu_for.is_some()),
            "E_CONTROLLERS_TARGET: require a desktop GPU profile"
        );
        grants(
            self.gpu_for.clone(),
            self.lookup.clone(),
            self.pointer_for.clone(),
            self.controllers_for.clone(),
        )
    }
}

/// Carries only the reviewed importers and the receipt identity through launch.
pub(super) struct InputApproval {
    pub(super) pointer: Option<String>,
    pub(super) controllers: Option<String>,
    #[cfg(windows)]
    pub(super) revoked: Box<dyn Fn() -> bool>,
}

#[cfg(windows)]
fn monitor(valid: impl Fn() -> bool + 'static) -> Box<dyn Fn() -> bool> {
    use std::{
        cell::Cell,
        time::{Duration, Instant},
    };
    // As in live development, poll the receipt at most once per 100 ms.
    let next = Cell::new(Some(Instant::now()));
    Box::new(move || {
        let Some(check) = next.get() else { return true };
        let now = Instant::now();
        if now < check {
            return false;
        }
        next.set(valid().then_some(now + Duration::from_millis(100)));
        next.get().is_none()
    })
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    request: Request,
    pins: BTreeMap<String, serde_json::Value>,
    approval: String,
}
const LIMIT: u64 = 2 << 20;
fn location(name: &str) -> Result<PathBuf> {
    ensure!(
        (1..=48).contains(&name.len())
            && name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && !name.starts_with('-'),
        "E_NAMED_NAME: use lowercase letters, digits and hyphens"
    );
    let dir = user_dir("linked-v1")?;
    for parent in dir.ancestors() {
        ensure!(
            !parent.join(".git").try_exists()?,
            "E_NAMED_STORE: use a private directory outside repositories"
        );
    }
    Ok(dir.join(format!("profile-{name}.json")))
}
fn digest(request: &Request, pins: &BTreeMap<String, serde_json::Value>) -> Result<String> {
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&("linked-v1", request, pins))?)
    ))
}
fn capture(mut request: Request) -> Result<(Receipt, Linked)> {
    ensure!(
        std::env::var_os("CI").is_none(),
        "E_NAMED_LOCAL: local operators only"
    );
    let path = location(&request.name)?;
    ensure!(
        is_profile(&request.profile) && request.profile.symlink_metadata()?.is_file(),
        "E_PROFILE_PATH"
    );
    request.profile = request.profile.canonicalize()?;
    ensure!(
        !path.starts_with(request.profile.parent().context("E_PROFILE_PATH")?),
        "E_NAMED_STORE: inside application directory"
    );
    let linked = Linked::load(&request.profile)?;
    let policy = request.grants()?;
    Instance::check_grants(&linked, linked.sha256(), &policy)?;
    let plans = crate::native::plans(&linked)?;
    let plan = &plans[usize::from(!request.headless)];
    let pins = BTreeMap::from([
        ("operatorFile".into(), json!(path)),
        ("hostPlanId".into(), json!(plan.plan_id)),
        ("componentSha256".into(), json!(linked.component_sha256())),
        ("profileSha256".into(), json!(linked.sha256())),
        ("selection".into(), json!(linked.profile())),
        (
            "target".into(),
            json!(if request.headless {
                "headless"
            } else {
                "desktop"
            }),
        ),
    ]);
    let approval = digest(&request, &pins)?;
    Ok((
        Receipt {
            request,
            pins,
            approval,
        },
        linked,
    ))
}
fn load(name: &str) -> Result<Receipt> {
    let path = location(name)?;
    regular(&path).context("E_NAMED_MISSING: preview and approve this name first")?;
    let mut data = Vec::new();
    fs::File::open(path)?
        .take(LIMIT + 1)
        .read_to_end(&mut data)?;
    ensure!(data.len() as u64 <= LIMIT, "E_NAMED_SIZE");
    let receipt: Receipt = serde_json::from_slice(&data)?;
    ensure!(
        receipt.request.name == name
            && serde_json::to_vec(&receipt)? == data
            && digest(&receipt.request, &receipt.pins)? == receipt.approval,
        "E_NAMED_CHANGED: revoke and review again"
    );
    Ok(receipt)
}
impl Action {
    pub fn reports_guest(&self) -> bool {
        matches!(
            self,
            Self::Preview(_)
                | Self::Approve { .. }
                | Self::Inspect { .. }
                | Self::Revoke { .. }
                | Self::Replay { .. }
        )
    }

    pub fn run(self) -> Result<()> {
        match self {
            #[cfg(windows)]
            Self::Stage(build) => return build.run(),
            Self::Preview(request) => println!(
                "{}",
                Decision::Inspected.report(serde_json::to_value(capture(request)?.0)?)
            ),
            Self::Approve { request, approve } => {
                let (receipt, _) = capture(request)?;
                ensure!(
                    receipt.approval == approve,
                    "E_NAMED_APPROVAL: scope differs from preview; review again"
                );
                let path = location(&receipt.request.name)?;
                let data = serde_json::to_vec(&receipt)?;
                ensure!(data.len() as u64 <= LIMIT, "E_NAMED_SIZE");
                fs::create_dir_all(path.parent().context("E_NAMED_STORE")?)?;
                ensure!(location(&receipt.request.name)? == path, "E_NAMED_STORE");
                create(&path, &data)
                    .context("E_NAMED_CREATE: revoke an existing name before replacing it")?;
                println!(
                    "{}",
                    Decision::Approved.report(json!({"approved":receipt.request.name,"executed":false,"approval":receipt.approval}))
                );
            }
            Self::Inspect { name } => println!(
                "{}",
                Decision::Inspected.report(serde_json::to_value(load(&name)?)?)
            ),
            Self::Revoke { name } => {
                let path = location(&name)?;
                regular(&path)?;
                fs::remove_file(path)?;
                println!("{}", Decision::Revoked.report(json!({"revoked":name})));
            }
            #[cfg(windows)]
            Self::Develop {
                name,
                approve_dev,
                staged_profile,
                state_tag,
            } => return develop(&name, approve_dev, staged_profile.zip(state_tag)),
            Self::Replay {
                name,
                save,
                restore,
            } => return replay(&name, save, restore),
        }
        Ok(())
    }
}

fn verified(name: &str) -> Result<(Receipt, Linked)> {
    let old = load(name)?;
    let (new, linked) = capture(old.request)
        .context("E_NAMED_STALE: cannot verify pinned inputs; inspect, revoke and review again")?;
    if old.approval != new.approval {
        let changed: Vec<_> = new
            .pins
            .iter()
            .filter(|(key, value)| old.pins.get(*key) != Some(*value))
            .map(|(key, value)| json!({"field":key,"approved":old.pins.get(key),"current":value}))
            .collect();
        anyhow::bail!("E_NAMED_STALE: revoke and review again: {}", json!(changed));
    }
    Ok((new, linked))
}

#[cfg(windows)]
fn develop(name: &str, token: Option<String>, staged: Option<(PathBuf, String)>) -> Result<()> {
    use loop_host::presentation::{self, Development};
    let (receipt, linked) = verified(name)?;
    let request = receipt.request;
    ensure!(!request.headless, "E_DEV_TARGET: approve a desktop profile");
    let program = request.profile.with_file_name(
        &linked
            .profile()
            .program
            .as_ref()
            .context("E_DEV_PROGRAM")?
            .file,
    );
    let mut scope = json!({"policy":"desktop-shaders-v1","namedApproval":receipt.approval,"watch":program,"changes":"WGSL sources only; no builds, Component replacement or new grants"});
    let staged=staged.map(|(path,tag)|->Result<_>{
        let manifest=path.canonicalize()?;
        ensure!(manifest!=request.profile && tag.len()==8 && tag.bytes().all(|c|c.is_ascii_alphanumeric()),"E_DEV_PROTOCOL");
        scope=json!({"policy":"desktop-root-v1","namedApproval":receipt.approval,"watch":manifest,"checkpointPrefix":tag,"changes":"trust new root code with the same bindings, grants and tagged response state; no builds"});
        Ok((manifest,<[u8;8]>::try_from(tag.as_bytes())?))
    }).transpose()?;
    let approval = format!("{:x}", Sha256::digest(serde_json::to_vec(&scope)?));
    let Some(token) = token else {
        println!(
            "{}",
            json!({"approval":approval,"scope":scope,"executed":false})
        );
        return Ok(());
    };
    ensure!(
        token == approval,
        "E_DEV_APPROVAL: review this live editing scope"
    );
    let policy = request.grants()?;
    let authorized = Box::new(move || {
        load(&request.name).is_ok_and(|record| record.approval == receipt.approval)
    });
    let (development, replacement) = if let Some((manifest, tag)) = staged {
        (
            None,
            Some(presentation::Replacement {
                manifest,
                tag,
                authorized,
                report: Box::new(|event| eprintln!("{}", json!(event))),
            }),
        )
    } else {
        (
            Some(Development {
                program,
                authorized,
                report: Box::new(|event| eprintln!("{}", json!(event))),
            }),
            None,
        )
    };
    let host = receipt.pins["hostPlanId"]
        .as_str()
        .context("E_NAMED_HOST")?;
    let (_, report) =
        crate::native::start(&linked, false, Some(host), policy, |linked, grants| {
            presentation::run(
                linked,
                linked.sha256(),
                grants,
                presentation::Options {
                    development,
                    replacement,
                    max_frames: request.frames.map(u64::from),
                    cancelled: Some(Box::new(crate::dev::cancellation_requested)),
                    ..Default::default()
                },
            )
        })?;
    println!(
        "{}",
        json!({"initialHostPlanId":host,"presentation":report})
    );
    Ok(())
}

pub fn replay(name: &str, save: bool, restore: Option<PathBuf>) -> Result<()> {
    let (new, linked) = verified(name)?;
    let request = new.request;
    let input = (request.pointer_for.is_some() || request.controllers_for.is_some()).then(|| {
        InputApproval {
            pointer: request.pointer_for,
            controllers: request.controllers_for,
            #[cfg(windows)]
            revoked: monitor(move || {
                load(&request.name).is_ok_and(|record| record.approval == new.approval)
            }),
        }
    });
    let output = if save {
        let path = location(name)?.with_file_name(format!(
            "state-{name}-{}.bin",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)?
                .as_nanos()
        ));
        Some(path)
    } else {
        None
    };
    let options = Options {
        gpu_for: request.gpu_for,
        lookup: request.lookup,
        frames: request.frames,
        write_state: output.clone(),
        restore_state: restore,
        ..Default::default()
    };
    let approved = linked.sha256().to_owned();
    launch(
        linked,
        approved,
        options,
        request.headless,
        Some(new.pins["hostPlanId"].as_str().context("E_NAMED_HOST")?),
        input,
    )?;
    if let Some(path) = output {
        eprintln!("Saved response: {}", path.display());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[test]
    fn input_flags_require_a_named_desktop_gpu_scope() {
        for flag in ["--pointer-for", "--controllers-for"] {
            let preview = [
                "loop",
                "profile",
                "preview",
                "demo",
                "demo.loop.toml",
                flag,
                "app",
            ];
            assert!(crate::Cli::try_parse_from(preview).is_err());
            let desktop = preview.into_iter().chain(["--gpu-for", "app"]);
            assert!(crate::Cli::try_parse_from(desktop.clone()).is_ok());
            assert!(crate::Cli::try_parse_from(desktop.chain(["--headless"])).is_err());
            assert!(
                crate::Cli::try_parse_from([
                    "loop",
                    "run",
                    "demo.loop.toml",
                    "--approve-plan",
                    "pin",
                    "--gpu-for",
                    "app",
                    flag,
                    "app"
                ])
                .is_err()
            );
        }
    }

    #[test]
    fn pointer_consent_is_separate_and_bound_to_desktop_importer() -> Result<()> {
        let original = r#"{"name":"demo","profile":"demo.loop.toml","headless":false,"gpuFor":"app","lookup":[],"frames":2}"#;
        let mut request: Request = serde_json::from_str(original)?;
        assert_eq!(serde_json::to_string(&request)?, original);
        assert!(request.grants()?.pointer.is_none());
        let pins = BTreeMap::new();
        let original = digest(&request, &pins)?;
        request.pointer_for = Some("app".into());
        let granted = digest(&request, &pins)?;
        assert_ne!(granted, original);
        assert_eq!(request.grants()?.pointer.as_deref(), Some("app"));
        request.pointer_for = Some("other".into());
        assert_ne!(digest(&request, &pins)?, granted);
        request.headless = true;
        assert!(request.grants().is_err());
        Ok(())
    }

    #[test]
    fn controller_consent_is_independent_and_pinned() -> Result<()> {
        let pointer_only = r#"{"name":"demo","profile":"demo.loop.toml","headless":false,"gpuFor":"app","pointerFor":"app","lookup":[],"frames":2}"#;
        let mut request: Request = serde_json::from_str(pointer_only)?;
        assert_eq!(serde_json::to_string(&request)?, pointer_only);
        assert!(request.grants()?.controllers.is_none());
        let pins = BTreeMap::new();
        let previous = digest(&request, &pins)?;
        request.controllers_for = Some("pad".into());
        let combined = digest(&request, &pins)?;
        assert_ne!(combined, previous);
        let both = request.grants()?;
        assert_eq!(both.controllers.as_deref(), Some("pad"));
        assert_eq!(both.pointer.as_deref(), Some("app"));
        request.pointer_for = None;
        let controllers_only = digest(&request, &pins)?;
        assert_ne!(controllers_only, combined);
        assert!(request.grants()?.pointer.is_none());
        request.controllers_for = Some("other".into());
        assert_ne!(digest(&request, &pins)?, controllers_only);
        request.headless = true;
        assert!(request.grants().is_err());
        request.headless = false;
        request.gpu_for = None;
        assert!(request.grants().is_err());
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn revoked_receipt_does_not_reactivate() {
        let valid = std::cell::Cell::new(false);
        let revoked = monitor(move || valid.replace(true));
        assert!(revoked());
        assert!(revoked());
    }
}
