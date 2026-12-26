//! Inert workspace bindings. A task name is never a shell command or a path.
use super::*;
use anyhow::ensure;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{fs, io::Read};

const INSPECT: &str = "local:manifest@1";
const DAG_VERIFY: &str = "local:dag-verify@1";
const DAG_CHECK: &str = "local:dag-check@1";
const WATCH: &str = "local:toml-watch@1";
const TOML: &str = "local:toml@1";
const KIT: &str = "local:host-kit@1";
const COMPONENT: &str = "local:component@1";

#[derive(Subcommand)]
pub enum Task {
    /// Serve a pinned diagnostic Component. Send [tasks,unavailable,requested] per line.
    Panel {
        component: PathBuf,
        #[arg(long)]
        sha256: String,
        /// Delegate one child slot of exactly this capacity to a parent Component.
        #[arg(long, value_parser = clap::value_parser!(u32).range(1..=4))]
        children: Option<u32>,
    },
    /// Browse local tasks with keyboard commands. Default for bare interactive loop.
    Browse {
        #[arg(long, default_value = ".")]
        root: PathBuf,
    },
    #[command(hide = true)]
    Supervised(Selection),
    /// List literal bindings. Does not load configuration or install tools.
    List {
        #[arg(long, default_value = ".")]
        root: PathBuf,
        #[arg(long)]
        json: bool,
    },
    /// Preview one binding and its inputs without executing it.
    Plan(Selection),
    /// Execute an exact binding. Put provider options after --.
    Run(Selection),
}
#[derive(Args)]
pub struct Selection {
    id: String,
    #[arg(long, default_value = ".")]
    root: PathBuf,
    #[arg(long)]
    json: bool,
    #[arg(long)]
    expect: Option<String>,
    #[arg(last = true)]
    args: Vec<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Extension {
    version: u32,
    tasks: Vec<Binding>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Binding {
    id: String,
    provider: String,
    profile: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    schema_version: u32,
    #[serde(skip)]
    embedded: bool,
    root: PathBuf,
    id: String,
    target: String,
    provider: String,
    provenance: String,
    args: Vec<String>,
    cost: &'static str,
    requested: Vec<&'static str>,
    grants: Vec<&'static str>,
    unavailable: Option<String>,
    input_digest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    rehearsal: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rollout: Option<rollout::Review>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dag: Option<serde_json::Value>,
}
pub(crate) fn literal(root: &Path, name: &str) -> Result<Option<Vec<u8>>> {
    let path = root.join(name);
    let meta = match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        other => other?,
    };
    ensure!(
        meta.is_file(),
        "E_TASK_INPUT: {name} must be a regular file"
    );
    let mut bytes = Vec::new();
    fs::File::open(path)?.take(65537).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 65536, "E_TASK_INPUT: {name} exceeds 64 KiB");
    Ok(Some(bytes))
}

struct Catalog {
    plans: Vec<Plan>,
    manifest: Option<dev::Manifest>,
}
impl Catalog {
    fn discover(root: &Path) -> Result<Self> {
        Self::load(root, true)
    }
    fn load(root: &Path, include_custom_tasks: bool) -> Result<Self> {
        let root = root
            .canonicalize()
            .context("E_TASK_ROOT: select an existing workspace directory")?;
        ensure!(root.is_dir(), "E_TASK_ROOT: expected directory");
        let toml = literal(&root, "loop.toml")?;
        let manifest = toml.as_deref().map(dev::Manifest::parse).transpose()?;
        let ext = if include_custom_tasks {
            literal(&root, "loop.tasks.json")?
        } else {
            None
        };
        let config = root.join("loop.config.ts").is_file();
        let digest = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&(&root, &toml, &ext, config))?)
        );
        let target = manifest.as_ref().map_or("unselected", |m| &m.name);
        let mut plans = Vec::new();
        let mut add = |id: &str,
                       provider: &str,
                       source: &str,
                       profile: Option<String>,
                       unavailable: Option<String>|
         -> Result<()> {
            ensure!(
                !plans.iter().any(|p: &Plan| p.id == id),
                "E_TASK_COLLISION: {id}"
            );
            let read = read_provider(provider);
            plans.push(Plan {
                schema_version: 1,
                embedded: manifest.as_ref().is_some_and(|m| m.replay_adapter()),
                root: root.clone(),
                id: id.into(),
                provider: provider.into(),
                provenance: source.into(),
                target: profile.unwrap_or_else(|| target.into()),
                args: vec![],
                cost: if provider == DAG_CHECK {
                    "trusted native tools; offline cache, not a sandbox"
                } else if read {
                    "local read"
                } else {
                    "host execution; may compile or download"
                },
                requested: if provider == DAG_CHECK {
                    vec![
                        "read:manifest",
                        "read:inputs",
                        "read:cache",
                        "execute:host",
                        "write:outputs",
                    ]
                } else if provider == DAG_VERIFY {
                    vec!["read:manifest", "read:dag", "read:inputs", "read:outputs"]
                } else if provider == rollout::PROVIDER {
                    vec!["read:manifest", "read:rollout"]
                } else if provider == rehearsal::PROVIDER {
                    vec!["read:manifest", "read:rehearsal"]
                } else if read {
                    vec!["read:manifest"]
                } else {
                    vec!["execute:host"]
                },
                grants: vec![],
                unavailable,
                input_digest: digest.clone(),
                rehearsal: None,
                rollout: None,
                dag: None,
            });
            Ok(())
        };
        add("inspect", INSPECT, "builtin", None, None)?;
        if manifest.is_some() {
            for id in ["build", "run"] {
                add(id, TOML, "loop.toml", None, None)?;
            }
            add("dev", WATCH, "loop.toml", None, None)?;
        } else if config {
            for id in ["dev", "build", "run"] {
                add(id,KIT,"loop.config.ts",None,Some("select --config loop.config.ts and a target; trusted host execution required".into()))?;
            }
        }
        if let Some(bytes) = ext {
            let ext: Extension = serde_json::from_slice(&bytes).context("parse loop.tasks.json")?;
            ensure!(ext.version == 1, "E_TASK_SCHEMA: expected version 1");
            for binding in ext.tasks {
                let id = &binding.id;
                ensure!(
                    !matches!(id.as_str(), "dev" | "run" | "build" | "inspect"),
                    "E_TASK_COLLISION: reserved intent {id}"
                );
                ensure!(
                    id.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
                        && id.len() <= 64
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
                    "E_TASK_ID: invalid task name"
                );
                match (binding.provider.as_str(), binding.profile) {
                    (provider, None) if read_provider(provider) || provider == DAG_CHECK => {
                        add(id, provider, "loop.tasks.json", None, None)?
                    }
                    (COMPONENT, Some(name)) if name.ends_with(".loop.toml") => {
                        loop_host::profile::check_filename(&name)?;
                        add(
                            id,
                            COMPONENT,
                            "loop.tasks.json",
                            Some(name),
                            Some(
                                "inspect the profile with loop compose and supply --approve-plan"
                                    .into(),
                            ),
                        )?;
                    }
                    _ => bail!(
                        "E_TASK_PROVIDER: unknown provider or invalid profile; only {COMPONENT} accepts a flat .loop.toml profile; no fallback"
                    ),
                }
            }
        }
        Ok(Self { plans, manifest })
    }
    fn select(&self, id: &str) -> Result<&Plan> {
        self.plans.iter().find(|p|p.id==id).with_context(||format!("E_TASK_MISSING: no {id} binding in selected root; use loop task list --root <directory>"))
    }
}

fn check_embedded_selectors(kit: &KitSelectors, operation: &str) -> Result<()> {
    ensure!(
        kit.target.is_none()
            && kit.profile.is_none()
            && kit.port.is_none()
            && !kit.trust_local_config
            && (operation == "run" || kit.instance.is_none()),
        "E_CONFIG_FLAGS: embedded games support --json and run --instance, not host-kit selectors"
    );
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Source {
    Config,
    Embedded,
    Project,
}

/// Direct and task execution consult the same validated manifest. A configured
/// source is never a fallback when a native profile cannot be prepared.
pub(crate) fn select(root: &Path, operation: &str, kit: &KitSelectors) -> Result<Source> {
    if kit.config.is_some() {
        return Ok(Source::Config);
    }
    if operation != "dev" && !root.is_dir() {
        return Ok(Source::Project);
    }
    let catalog = Catalog::load(root, false)?;
    let plan = catalog.select(operation)?;
    if operation != "dev" && plan.embedded {
        check_embedded_selectors(kit, operation)?;
        return Ok(Source::Embedded);
    }
    if plan.provider == KIT && operation == "dev" {
        return Ok(Source::Config);
    }
    legacy_selection(root, operation)?;
    if let Some(reason) = &plan.unavailable {
        bail!("E_TASK_UNAVAILABLE: {reason}");
    }
    reject_unselected_kit_flags(kit)?;
    Ok(Source::Project)
}

mod browser;
mod rehearsal;
mod rollout;
pub(crate) mod watch;
pub use browser::browse;

fn read_provider(provider: &str) -> bool {
    matches!(
        provider,
        INSPECT | rehearsal::PROVIDER | rollout::PROVIDER | DAG_VERIFY
    )
}

impl Plan {
    fn read_only(&self) -> bool {
        read_provider(&self.provider)
    }
    // Parse provider flags once using the legacy command grammar, before approval.
    // Never let an argument change providers after the digest has been checked.
    fn bind(&mut self) -> Result<Option<Command>> {
        if self.read_only() {
            ensure!(
                self.args.is_empty() || self.provider == DAG_VERIFY,
                "E_TASK_ARGS: read tasks take no arguments"
            );
            if self.provider == rehearsal::PROVIDER {
                self.rehearsal = Some(rehearsal::read(&self.root)?);
            } else if self.provider == rollout::PROVIDER {
                self.rollout = Some(rollout::read(&self.root)?);
            } else if self.provider == DAG_VERIFY {
                #[derive(clap::Parser)]
                #[command(disable_help_flag = true)]
                struct Scope {
                    #[arg(long)]
                    changed: Vec<String>,
                }
                let scope = Scope::try_parse_from(std::iter::once(&self.id).chain(&self.args))
                    .context("E_TASK_ARGS: expected --changed PATH")?;
                self.dag = Some(loop_host::dag_host::verify_records(
                    &literal(&self.root, "plan.json")?.context("E_DAG_PLAN: missing plan.json")?,
                    &literal(&self.root, "receipt.json")?
                        .context("E_DAG_RECEIPT: missing receipt.json")?,
                    &self.root,
                    true,
                    &scope.changed,
                )?);
            }
            return Ok(None);
        }
        if self.provider == COMPONENT {
            return self.bind_component().map(Some);
        }
        let path = self.root.to_str().context("non-UTF-8 root")?;
        let cmd = Cli::try_parse_from(
            ["loop", &self.id, path]
                .into_iter()
                .chain(self.args.iter().map(String::as_str)),
        )?
        .command;
        if let Command::Run { composed, .. } = &cmd {
            ensure!(
                composed.approve_plan.is_none() && !crate::composed::is_profile(&self.root),
                "E_TASK_PROVIDER: select an explicit local:component@1 binding or run a .loop.toml file directly"
            );
        }
        let kit = match &cmd {
            Command::Run { kit, .. } | Command::Dev { kit, .. } | Command::Build { kit, .. } => kit,
            _ => bail!("E_TASK_PROVIDER: not a workspace operation"),
        };
        if let Some(config) = &kit.config {
            ensure!(
                config == Path::new("loop.config.ts") && self.root.join(config).is_file(),
                "E_TASK_PROVIDER: task binding requires a local loop.config.ts; use explicit legacy invocation for other files"
            );
            if let Command::Run {
                headless, writable, ..
            } = &cmd
            {
                ensure!(
                    !headless
                        && !writable
                        && !self
                            .args
                            .iter()
                            .any(|s| s == "--actions" || s.starts_with("--actions=")),
                    "E_CONFIG_FLAGS: legacy options are not host-kit grants"
                );
            }
            self.provider = KIT.into();
            // Discovery never starts Bun. Bind preview to the entry point and
            // lock inputs. Import closure is checked separately at remembered use.
            let mut inputs = Sha256::new();
            inputs.update(self.input_digest.as_bytes());
            for name in [
                "loop.config.ts",
                "loop.package.json",
                "package.json",
                "bun.lock",
            ] {
                inputs.update(name.as_bytes());
                let path = self.root.join(name);
                if path.try_exists()? {
                    let metadata = fs::symlink_metadata(&path)?;
                    ensure!(
                        metadata.is_file() && metadata.len() <= 8 * 1024 * 1024,
                        "E_TASK_INPUT: invalid or oversized {name}"
                    );
                    inputs.update(Sha256::digest(fs::read(path)?));
                }
            }
            self.input_digest = format!("{:x}", inputs.finalize());
            self.provenance = "loop.config.ts".into();
            self.target = kit.target.clone().unwrap_or_else(|| "unselected".into());
            self.cost = "trusted host execution; same-user authority, not sandboxed";
            self.unavailable = if kit.target.is_none() {
                Some("select an explicit --target for a host task".into())
            } else if self.id == "dev" && (kit.use_remembered || kit.remember_here) {
                Some("live dev requires one-shot consent".into())
            } else if !kit.trust_local_config && !kit.use_remembered {
                Some("select --trust-local-config once or recheck with --use-remembered".into())
            } else {
                None
            };
        } else if self.provider == WATCH {
            reject_unselected_kit_flags(kit)?;
            let Command::Dev { once, offline, .. } = &cmd else {
                bail!("E_TASK_PROVIDER: expected dev")
            };
            self.cost = watch::cost(*once, *offline);
            self.input_digest = watch::fingerprint(&self.root, &self.input_digest)?;
        } else if self.provider == TOML {
            if matches!(
                cmd,
                Command::Build {
                    check_cases: true,
                    ..
                }
            ) {
                reject_unselected_kit_flags(kit)?;
                self.input_digest = dev::moonbit::checked_inputs(&self.root, &self.input_digest)?;
                self.cost =
                    "trusted offline MoonBit build; run cases.json before replacing the Component";
                return Ok(Some(cmd));
            }
            self.input_digest = watch::fingerprint(&self.root, &self.input_digest)?;
            if let Command::Run { invocation, .. } = &cmd
                && let Some(path) = &invocation.wit_input
            {
                let input = crate::typed_world::read_call_input(path)?;
                self.input_digest = format!(
                    "{:x}",
                    Sha256::new()
                        .chain_update(&self.input_digest)
                        .chain_update(input)
                        .finalize()
                );
            }
            if self.embedded {
                check_embedded_selectors(kit, &self.id)?;
            } else if !matches!(&cmd, Command::Run { invocation, .. } if invocation.wit_input.is_some())
            {
                reject_unselected_kit_flags(kit)?;
            }
            if matches!(
                cmd,
                Command::Build { offline: true, .. } | Command::Run { offline: true, .. }
            ) {
                self.cost = "trusted host execution; offline source build";
            }
        }
        Ok(Some(cmd))
    }
    // Only the operator supplies arguments. A literal task selects the profile,
    // never a host executable, write path or capability grant. Reuse direct run.
    fn bind_component(&mut self) -> Result<Command> {
        let path = self.root.join(&self.target);
        let linked = loop_host::profile::Linked::load(&path)?;
        let mut command = Cli::try_parse_from(
            ["loop", "run", path.to_str().context("non-UTF-8 profile")?]
                .into_iter()
                .chain(self.args.iter().map(String::as_str)),
        )?
        .command;
        let Command::Run {
            headless,
            native,
            composed,
            ..
        } = &mut command
        else {
            unreachable!()
        };
        let plans = crate::native::plans(&linked)?;
        let host = &plans[usize::from(!*headless)].plan_id;
        ensure!(
            native.expect_host.as_ref().is_none_or(|id| id == host),
            "E_PLAN_CHANGED: host changed; review loop compose"
        );
        native.expect_host = Some(host.clone());
        if let Some(pin) = &composed.approve_plan {
            ensure!(
                pin == linked.sha256(),
                "E_TASK_STALE: profile changed; review loop compose"
            );
            self.unavailable = None;
        }
        self.cost = "pinned local Component; no build or config execution";
        self.input_digest = sha256_bytes(&serde_json::to_vec(&(
            &self.input_digest,
            linked.sha256(),
            linked.component_sha256(),
            host,
        ))?);
        Ok(command)
    }
    fn digest(&self) -> Result<String> {
        Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(self)?)))
    }
    fn preview(&self) -> Result<serde_json::Value> {
        Ok(json!({"schemaVersion":1,"plan":self,"digest":self.digest()?}))
    }
}

pub fn execute(task: Task) -> Result<()> {
    let (selection, run) = match task {
        Task::Browse { root } => return browse(&root),
        Task::Panel {
            component,
            sha256,
            children,
        } => {
            return crate::typed_world::serve_panel(&component, &sha256, children);
        }
        Task::Supervised(s) => {
            // Do not start the task until the parent has attached process supervision.
            let mut ready = [0];
            std::io::stdin().read_exact(&mut ready)?;
            ensure!(
                ready == [1] && s.expect.is_some(),
                "E_TASK_START: missing preview"
            );
            (s, true)
        }
        Task::List { root, json } => {
            let catalog = Catalog::discover(&root)?;
            if json {
                println!("{}", json!({"schemaVersion":1,"tasks":catalog.plans}));
            } else {
                for p in catalog.plans {
                    println!(
                        "{}  {}  {}  {}  {}",
                        p.id,
                        p.target,
                        p.provider,
                        p.provenance,
                        p.unavailable.as_deref().unwrap_or(p.cost)
                    );
                }
            }
            return Ok(());
        }
        Task::Plan(s) => (s, false),
        Task::Run(s) => (s, true),
    };
    let Selection {
        id,
        root,
        json,
        expect,
        args,
    } = selection;
    let catalog = Catalog::discover(&root)?;
    let dev = catalog
        .select("dev")
        .ok()
        .and_then(|p| p.unavailable.clone());
    let mut plan = catalog
        .plans
        .into_iter()
        .find(|p| p.id == id)
        .context("E_TASK_MISSING: use loop task list --root <directory>")?;
    plan.args = args;
    let (check, command) = if plan.provider == DAG_CHECK {
        ensure!(
            !run || expect.is_some(),
            "E_TASK_PIN: review the task plan and pass --expect DIGEST"
        );
        let check = crate::dag_host::check::Check::prepare(&plan.root, &plan.args)?;
        plan.dag = Some(serde_json::to_value(&check)?);
        (Some(check), None)
    } else {
        (None, plan.bind()?)
    };
    let digest = plan.digest()?;
    ensure!(
        !run || plan.rollout.is_none() || expect.is_some(),
        "E_ROLLOUT_PIN: review the plan and pass --expect DIGEST"
    );
    ensure!(
        expect.is_none_or(|pin| pin == digest),
        "E_TASK_STALE: preview changed; plan again"
    );
    if !run {
        let proposal = plan.preview()?;
        println!(
            "{}",
            if json {
                proposal.to_string()
            } else {
                serde_json::to_string_pretty(&proposal)?
            }
        );
    } else if plan.read_only() || check.is_some() {
        let result = if let Some(check) = check {
            json!({"status":"checked","receipt":check.run()?})
        } else {
            match &plan.rehearsal {
                Some(summary) => {
                    json!({"executedConfig":false,"head":summary["head"],"status":"consistent"})
                }
                None if plan.dag.is_some() => {
                    json!({"executedConfig":false,"status":"current-inputs"})
                }
                None if plan.rollout.is_some() => {
                    json!({"executedConfig":false,"status":"pins-match","deployed":false})
                }
                None => json!({"executedConfig":false,"manifest":catalog.manifest,"dev":dev}),
            }
        };
        let report = json!({"schemaVersion":1,"status":"ok","plan":plan,"digest":digest,"grants":plan.requested,"result":result});
        println!(
            "{}",
            if json {
                report.to_string()
            } else {
                serde_json::to_string_pretty(&report)?
            }
        );
    } else {
        ensure!(
            !json,
            "E_TASK_ARGS: use -- --json for a game or configured kit; legacy tasks retain provider output"
        );
        if let Some(reason) = plan.unavailable {
            bail!("E_TASK_UNAVAILABLE: {reason}");
        }
        dispatch(command.context("E_TASK_PROVIDER: missing dispatch")?)?;
    }
    Ok(())
}
