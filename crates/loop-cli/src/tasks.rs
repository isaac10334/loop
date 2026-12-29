//! Inert workspace bindings. A task name is never a shell command or a path.
use super::*;
use anyhow::ensure;
use loop_core::workspace_preview::{
    COMPONENT, DAG_CHECK, DAG_VERIFY, DiscoveredBinding, INSPECT, MAX_CATALOG, Recipe,
    discover_catalog, read_provider,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{fs, io::Read};

const WATCH: &str = "local:toml-watch@1";
const TOML: &str = "local:toml@1";
const KIT: &str = "local:host-kit@1";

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
    /// Capture a portable query from a selection on stdin and a pinned graph planner.
    Capture(portable::Capture),
    /// Preview a captured query on stdin against the current literal catalog. No tools run.
    Preview(portable::Preview),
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
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    schema_version: u32,
    #[serde(skip)]
    embedded: bool,
    #[serde(skip)]
    supports_offline: bool,
    root: PathBuf,
    id: String,
    target: String,
    provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    recipe: Option<Recipe>,
    #[serde(skip_serializing_if = "Option::is_none")]
    alias_of: Option<String>,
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
    loop_host::dag_host::read_root_manifest(root, name, MAX_CATALOG)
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
                       binding: Option<&DiscoveredBinding>,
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
                supports_offline: manifest
                    .as_ref()
                    .is_some_and(|m| m.language.supports_offline()),
                root: root.clone(),
                id: id.into(),
                provider: provider.into(),
                provenance: source.into(),
                target: binding
                    .and_then(|b| b.profile.clone())
                    .unwrap_or_else(|| target.into()),
                recipe: binding.and_then(|b| b.recipe.clone()),
                alias_of: binding.and_then(|b| b.alias_of.clone()),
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
            let bindings =
                discover_catalog(std::str::from_utf8(&bytes)?).map_err(anyhow::Error::msg)?;
            for binding in bindings {
                let unavailable = (binding.provider == COMPONENT).then(|| {
                    "inspect the profile with loop compose and supply --approve-plan".into()
                });
                add(
                    &binding.id,
                    &binding.provider,
                    "loop.tasks.json",
                    Some(&binding),
                    unavailable,
                )?;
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

pub(crate) fn check_config_dev_flags(once: bool, offline: bool) -> Result<()> {
    ensure!(
        !once && !offline,
        "E_CONFIG_FLAGS: --once and --offline require a TOML project"
    );
    Ok(())
}

mod browser;
mod portable;
mod rehearsal;
mod rollout;
pub(crate) mod watch;
pub use browser::browse;

impl Plan {
    fn label(&self) -> std::borrow::Cow<'_, str> {
        match &self.alias_of {
            Some(target) => format!("{} -> {target}", self.id).into(),
            None => self.id.as_str().into(),
        }
    }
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
        if let Command::Dev { once, offline, .. } = &cmd
            && self.provider == KIT
        {
            check_config_dev_flags(*once, *offline)?;
        }
        if matches!(self.provider.as_str(), WATCH | TOML)
            && matches!(
                cmd,
                Command::Dev { offline: true, .. }
                    | Command::Build { offline: true, .. }
                    | Command::Run { offline: true, .. }
            )
        {
            ensure!(
                self.supports_offline,
                "E_TASK_OFFLINE: TOML --offline requires Rust or MoonBit sources"
            );
        }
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
                Some("cancel, select --trust-local-config once, add --remember-here for bounded local consent or recheck with --use-remembered".into())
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
            self.unavailable = composed
                .check_bindings(&linked, pin)
                .err()
                .map(|e| e.to_string());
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
        Ok(decision::Decision::Inspected
            .report(json!({"binary":std::env::current_exe()?,"plan":self,"digest":self.digest()?})))
    }
}

pub fn execute(task: Task) -> Result<()> {
    let (selection, run) = match task {
        Task::Capture(options) => return portable::capture(options),
        Task::Preview(options) => return portable::preview(options),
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
                        p.label(),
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
    let catalog = Catalog::discover(&selection.root)?;
    let guest_json = selection.json
        && catalog
            .select(&selection.id)
            .is_ok_and(|plan| plan.provider == COMPONENT);
    let result = execute_selection(catalog, selection, run);
    if guest_json && let Err(error) = &result {
        let mut report = decision::Decision::failure(error);
        report["operation"] = json!("task");
        report["diagnostics"][0]["phase"] = json!("invocation");
        println!("{report}");
        std::process::exit(kit_commands::KitError::from(format!("{error:#}")).exit_code());
    }
    result
}

fn execute_selection(catalog: Catalog, selection: Selection, run: bool) -> Result<()> {
    let Selection {
        id,
        json,
        expect,
        args,
        ..
    } = selection;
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
        let check =
            crate::dag_host::check::Check::prepare(&plan.root, &plan.args, plan.recipe.as_ref())?;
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
            !json || plan.provider == COMPONENT,
            "E_TASK_ARGS: use -- --json for a game or configured kit; legacy tasks retain provider output"
        );
        if let Some(reason) = plan.unavailable {
            if plan.provider == COMPONENT && reason.starts_with("E_") {
                bail!("{reason}");
            }
            bail!("E_TASK_UNAVAILABLE: {reason}");
        }
        dispatch(command.context("E_TASK_PROVIDER: missing dispatch")?)?;
    }
    Ok(())
}
