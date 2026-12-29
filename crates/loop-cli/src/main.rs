mod assembly;
mod cli_requirement;
#[cfg(test)]
mod cli_tests;
mod cloud;
mod composed;
mod config_process;
mod dag_host;
mod decision;
mod dev;
mod ez;
mod native;
mod replay_build;
fn sha256_bytes(bytes: &[u8]) -> String {
    use sha2::Digest;
    format!("{:x}", sha2::Sha256::digest(bytes))
}
mod kit_commands;
mod manage;
mod meta_graph_host;
mod oracle;
mod plugin;
mod tasks;
mod toolchain_host;
mod trust;
mod tui;
mod typed_world;
mod workspace;
use anyhow::{Context, Result, bail};
use clap::{Args, Parser, Subcommand};
use loop_host::{Action, Notes, Rights};
use std::path::{Path, PathBuf};

#[derive(Parser)]
#[command(
    name = "loop",
    version,
    after_help = "Review local bytes with loop ez FILE --inspect --json or loop compose APP.loop.toml. See loop skills show loop-component.",
    about = "Create, build and run local component applications and trusted host kits"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}
#[derive(Args, Default)]
struct KitSelectors {
    #[arg(long)]
    config: Option<PathBuf>,
    #[arg(long)]
    target: Option<String>,
    #[arg(long)]
    instance: Option<String>,
    /// Once: allow same-user host code, not a sandbox.
    #[arg(long)]
    trust_local_config: bool,
    /// Also save this exact checked execution scope in local user storage.
    #[arg(long, requires_all=["trust_local_config", "config", "target"])]
    remember_here: bool,
    /// Recheck a prior local approval without falling back to fresh trust.
    #[arg(long, conflicts_with="trust_local_config", requires_all=["config", "target"])]
    use_remembered: bool,
    #[arg(long)]
    port: Option<u16>,
    #[arg(long)]
    profile: Option<String>,
    #[arg(long)]
    json: bool,
}
#[derive(Args)]
struct CreateOptions {
    #[command(flatten)]
    legacy: dev::Create,
    /// Select an official starter (browser, native, headless, or no-Bun literal); absent preserves legacy create.
    #[arg(long, value_parser = ["browser", "native", "headless", "literal"])]
    kit: Option<String>,
    #[arg(long)]
    json: bool,
}
#[derive(Subcommand)]
enum Command {
    /// Review, install or roll back pinned local provider packages.
    Assembly(assembly::Assembly),
    /// Review, approve, inspect or revoke operator-local linked launches.
    Profile {
        #[command(subcommand)]
        command: composed::named::Action,
    },
    /// Verify and statically link a pinned Component profile without executing it.
    Compose {
        profile: PathBuf,
        /// Write the linked Component to a new file, without overwriting.
        #[arg(long)]
        output: Option<PathBuf>,
    },
    /// Discover, preview or run workspace tasks by id.
    Task {
        #[command(subcommand)]
        command: tasks::Task,
    },
    /// Inspect or forget local config consent. No execution or downloads.
    Trust {
        #[command(subcommand)]
        command: trust::Action,
    },
    /// Download and install the latest Windows release.
    Upgrade,
    /// Remove this managed installation; keep projects and Rust.
    Uninstall,
    /// Report prerequisites without executing project configuration.
    Doctor {
        #[arg(default_value = ".")]
        root: PathBuf,
        #[arg(long)]
        json: bool,
    },
    /// Create a Rust game host (`--template game --language rust`), desktop starter (`--template desktop`), component, or TS host kit (`--kit`).
    Create(CreateOptions),
    /// Add a source component to an existing workspace.
    Add {
        #[command(subcommand)]
        command: Add,
    },
    /// Build sources and run (native wgpu viewport or `--headless` replay for Rust game hosts, or trusted host config).
    #[command(
        after_help = "Review a linked guest with loop compose APP.loop.toml, then use --approve-plan SHA --headless --json. For import-free invoke-v1 use loop ez FILE --inspect --json. Preview with loop task plan run --json -- --config loop.config.ts --target ID. Cancel by stopping here, use --trust-local-config once or add --remember-here for this scope. Config trust grants no guest capabilities."
    )]
    Run {
        /// Replay an approved local linked profile, without overrides or project config.
        #[arg(long, exclusive = true)]
        named: Option<String>,
        #[arg(default_value = ".")]
        path: PathBuf,
        #[arg(long)]
        headless: bool,
        #[command(flatten)]
        invocation: Box<typed_world::Invocation>,
        #[command(flatten)]
        composed: Box<composed::Options>,
        #[arg(long)]
        writable: bool,
        /// Use prepared dependencies for Rust or the pinned LOOP_MOONBIT_TOOLS cache without downloads.
        #[arg(long, conflicts_with = "config")]
        offline: bool,
        /// Record explicit operator consent for pinned Rust build tools (cargo/rustc SHA-256).
        #[arg(long, conflicts_with = "config")]
        approve_tools: bool,
        #[command(flatten)]
        native: Box<native::Options>,
        #[command(flatten)]
        kit: KitSelectors,
    },
    /// Produce a component, verified Rust game build DAG receipt, or relocatable host-kit bundle.
    Build {
        #[arg(default_value = ".")]
        path: PathBuf,
        #[arg(long)]
        release: bool,
        /// Use frozen Cargo dependencies or the prepared LOOP_MOONBIT_TOOLS cache.
        #[arg(long, conflicts_with = "config")]
        offline: bool,
        /// Check a staged MoonBit guest against project cases.json before replacing it.
        #[arg(long, requires = "offline", conflicts_with_all = ["approve_tools", "config"])]
        check_cases: bool,
        /// Record explicit operator consent for pinned Rust build tools (cargo/rustc SHA-256).
        #[arg(long, conflicts_with = "config")]
        approve_tools: bool,
        #[command(flatten)]
        kit: KitSelectors,
    },
    /// Rebuild a trusted TOML project on edits or run a foreground host kit.
    Dev {
        #[arg(default_value = ".")]
        root: PathBuf,
        /// Build and preview once without starting a watcher (TOML only).
        #[arg(long, conflicts_with = "config")]
        once: bool,
        /// Use frozen Cargo dependencies or prepared MoonBit tools (TOML only).
        #[arg(long, conflicts_with = "config")]
        offline: bool,
        #[command(flatten)]
        kit: KitSelectors,
    },
    /// Inspect literal files, plans, or snapshots without executing configuration unless explicitly requested.
    Inspect {
        #[arg(default_value = ".")]
        root: PathBuf,
        #[arg(long, conflicts_with_all = ["snapshot", "evaluate_config", "config", "trust_local_config", "target", "instance", "port", "profile"])]
        plan: Option<PathBuf>,
        #[arg(long, conflicts_with_all = ["plan", "evaluate_config", "config", "trust_local_config", "target", "instance", "port", "profile"])]
        snapshot: Option<PathBuf>,
        #[arg(long)]
        evaluate_config: bool,
        #[command(flatten)]
        kit: KitSelectors,
    },
    /// Stop exactly one owned instance, leaving siblings running.
    Stop {
        instance: String,
        #[arg(long)]
        root: PathBuf,
        #[arg(long)]
        target: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Restart an owned instance in a fresh epoch; config trust is required again.
    Restart {
        instance: String,
        #[arg(long)]
        root: PathBuf,
        #[arg(long)]
        target: Option<String>,
        #[arg(long)]
        trust_local_config: bool,
        #[arg(long)]
        json: bool,
    },
    #[command(hide = true)]
    NativeSurface {
        #[arg(long)]
        profile_dir: PathBuf,
        #[arg(long)]
        instance_id: String,
        #[arg(long)]
        epoch: String,
    },
    #[command(hide = true)]
    NativeComponent {
        #[arg(long)]
        component: PathBuf,
        #[arg(long)]
        expected_sha256: String,
        #[arg(long)]
        profile_dir: PathBuf,
        #[arg(long)]
        instance_id: String,
        #[arg(long)]
        epoch: String,
        #[arg(long)]
        source: String,
        #[arg(long)]
        writable: bool,
    },
    /// Run the language-agnostic black-box WIT-boundary oracle against a Wasm Component.
    Oracle(oracle::Options),
    /// Install, list, inspect, verify, enable, disable, remove, or run pinned import-free CLI Components.
    Plugin(plugin::Options),
    /// Inspect, approve, and verify pinned toolchains behind ExecutionContext + ToolchainProvider.
    Toolchain(toolchain_host::Options),
    /// Deterministically plan a code-defined Wasm Component Task DAG without executing tools.
    Plan(dag_host::PlanOptions),
    /// Run or verify a code-defined Wasm Component Task DAG with capability-leased toolchains.
    Dag(dag_host::DagOptions),
    /// Run an embedded or resident development session, or manage workspace views.
    Workspace(meta_graph_host::Options),
    /// Managed & self-hostable Loop Cloud server and registry CLI.
    Cloud {
        #[command(subcommand)]
        command: cloud::CloudCommand,
    },
    /// Inspect or invoke an import-free invoke-v1 Component (TUI or native).
    Ez(ez::EzOptions),
    /// Read offline guidance with skills show ID. Mutations plan unless --write is explicit.
    Skills {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
}
#[derive(Subcommand)]
enum Add {
    Component {
        name: String,
        #[arg(long, value_enum, default_value = "moonbit")]
        language: dev::Language,
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
    },
}
fn main() {
    if let Err(error) = execute() {
        let args: Vec<String> = std::env::args().skip(1).collect();
        let new_mode = args.iter().any(|arg| {
            arg == "--config"
                || arg.starts_with("--config=")
                || arg == "--kit"
                || arg.starts_with("--kit=")
        }) || args.first().is_some_and(|arg| {
            ["dev", "inspect", "stop", "restart", "skills", "task"].contains(&arg.as_str())
        });
        if new_mode {
            let message = format!("{error:#}");
            let prefix = message.split(':').next().unwrap_or("");
            let code = if prefix.starts_with("E_") {
                prefix.to_owned()
            } else {
                "E_RUNTIME".to_owned()
            };
            let failure = kit_commands::KitError { code, message };
            if args.first().is_some_and(|s| s == "task") && args.iter().any(|s| s == "--json") {
                let mut report = decision::Decision::failure(&error);
                report["operation"] = serde_json::json!("task");
                report["diagnostics"][0]["phase"] = serde_json::json!("invocation");
                println!("{report}");
                std::process::exit(failure.exit_code());
            }
            if args.iter().any(|arg| arg == "--json") {
                println!(
                    "{}",
                    serde_json::json!({"schemaVersion":1,"operation":args.first(),"status":"failed","diagnostics":[{"code":failure.code,"phase":"invocation","message":failure.message}]})
                );
            } else {
                if failure.message.starts_with(&format!("{}:", failure.code)) {
                    eprintln!("{}", failure.message);
                } else {
                    eprintln!("{}: {}", failure.code, failure.message);
                }
            }
            std::process::exit(failure.exit_code());
        }
        eprintln!("error: {error:#}");
        std::process::exit(1);
    }
}
fn request(operation: &str, root: PathBuf, kit: KitSelectors) -> kit_commands::KitRequest {
    kit_commands::KitRequest {
        operation: operation.into(),
        root,
        config: kit.config,
        target: kit.target,
        instance: kit.instance,
        trust_local_config: kit.trust_local_config,
        remember_here: kit.remember_here,
        use_remembered: kit.use_remembered,
        plan: None,
        snapshot: None,
        json: kit.json,
        kit: None,
        port: kit.port,
        profile: kit.profile,
        release: false,
        evaluate_config: false,
    }
}
fn execute_kit(request: kit_commands::KitRequest) -> Result<()> {
    let json = request.json;
    match kit_commands::execute(request) {
        Ok(value) => {
            if json {
                println!("{}", serde_json::to_string(&value)?);
            } else {
                println!("{}", serde_json::to_string_pretty(&value)?);
            }
            Ok(())
        }
        Err(error) => {
            if json {
                println!(
                    "{}",
                    serde_json::json!({"schemaVersion":1,"status":"failed","diagnostics":[{"code":error.code,"message":error.message}]})
                );
            } else {
                eprintln!("{}: {}", error.code, error.message);
            }
            std::process::exit(error.exit_code());
        }
    }
}
fn reject_unselected_kit_flags(kit: &KitSelectors) -> Result<()> {
    if kit.config.is_none()
        && (kit.target.is_some()
            || kit.instance.is_some()
            || kit.trust_local_config
            || kit.port.is_some()
            || kit.profile.is_some()
            || kit.json)
    {
        bail!("E_CONFIG_FLAGS: host-kit selectors require explicit --config loop.config.ts");
    }
    Ok(())
}
fn legacy_selection(path: &Path, operation: &str) -> Result<()> {
    if path.is_dir() && path.join("loop.config.ts").exists() {
        if !path.join("loop.toml").exists() {
            bail!(
                "E_CONFIG_OPT_IN: loop.config.ts is present; use loop {operation} {} --config loop.config.ts --trust-local-config",
                path.display()
            );
        }
        eprintln!("loop.config.ts ignored: legacy loop.toml selected; use --config to opt in");
    }
    Ok(())
}
fn execute() -> Result<()> {
    use std::io::IsTerminal;
    dev::install_cancellation()?;
    if std::env::args_os().len() == 1
        && std::io::stdin().is_terminal()
        && std::io::stdout().is_terminal()
    {
        return tasks::browse(Path::new("."));
    }
    let command = Cli::parse().command;
    // Select the output contract from parsed options, never from guest input.
    let guest_json = match &command {
        Command::Ez(options) => Some(options.json),
        Command::Compose { .. } | Command::Run { named: Some(_), .. } => Some(true),
        Command::Profile { command } if command.reports_guest() => Some(true),
        Command::Run {
            path,
            composed,
            kit,
            ..
        } if composed.approve_plan.is_some() || composed::is_profile(path) => Some(kit.json),
        _ => None,
    };
    if let Err(error) = dispatch(command) {
        let Some(json) = guest_json else {
            return Err(error);
        };
        let report = decision::Decision::failure(&error);
        if json {
            println!("{report}");
        }
        eprintln!("error: {error:#}\n{}", report["repair"].as_str().unwrap());
        std::process::exit(1);
    }
    Ok(())
}
fn dispatch(command: Command) -> Result<()> {
    match command {
        Command::Assembly(command) => command.run(),
        Command::Profile { command } => command.run(),
        Command::Compose { profile, output } => composed::inspect(&profile, output.as_deref()),
        Command::Task { command } => tasks::execute(command),
        Command::Trust { command } => trust::manage(command),
        Command::Upgrade => manage::start("Upgrade"),
        Command::Uninstall => manage::start("Uninstall"),
        Command::Doctor { root, json } => {
            if json {
                let tools: Vec<serde_json::Value> = ["bun", "cargo", "rustc"].into_iter().map(|tool| {
                    let mut command = std::process::Command::new(tool);
                    command.current_dir(&root).env("RUSTUP_AUTO_INSTALL", "0").env("BUN_RUNTIME_TRANSPILER_CACHE_PATH", "0").env_remove("BUN_OPTIONS").env_remove("NODE_OPTIONS");
                    if tool == "bun" { command.args(["--no-install", "--no-env-file"]); }
                    let result = command.arg("--version").output();
                    match result {
                        Ok(output) if output.status.success() => serde_json::json!({"id":tool,"available":true,"version":String::from_utf8_lossy(&output.stdout).trim()}),
                        Ok(output) => serde_json::json!({"id":tool,"available":false,"diagnostic":String::from_utf8_lossy(&output.stderr).trim()}),
                        Err(error) => serde_json::json!({"id":tool,"available":false,"diagnostic":error.to_string()}),
                    }
                }).collect();
                let value = serde_json::json!({"schemaVersion":1,"operation":"doctor","executedConfig":false,"root":root,"configPresent":root.join("loop.config.ts").is_file(),"platform":{"os":std::env::consts::OS,"arch":std::env::consts::ARCH,"officialNativeSupported":cfg!(windows)},"tools":tools,"status":"ok","diagnostics":[]});
                println!("{value}");
                Ok(())
            } else {
                dev::doctor()
            }
        }
        Command::Create(options) => {
            if let Some(kit) = options.kit {
                let args: Vec<String> = std::env::args().collect();
                if args.iter().any(|arg| {
                    [
                        "--host",
                        "--host-source",
                        "--template-dir",
                        "--template",
                        "--language",
                    ]
                    .iter()
                    .any(|flag| arg == flag || arg.starts_with(&format!("{flag}=")))
                }) {
                    if kit == "native"
                        && matches!(options.legacy.language, Some(dev::Language::Rust))
                    {
                        bail!(
                            "E_CONFIG_FLAGS: --kit native selects a TypeScript host. For the Rust native wgpu game host use `loop create <path> --template game --language rust --yes`. For the Rust Component desktop starter use `loop create <path> --template desktop --language rust --yes` (WebView2 presentation)."
                        );
                    }
                    bail!("E_CONFIG_FLAGS: --kit cannot be combined with legacy create flags");
                }
                let mut req = request(
                    "create",
                    options.legacy.path,
                    KitSelectors {
                        json: options.json,
                        ..Default::default()
                    },
                );
                req.kit = Some(kit);
                execute_kit(req)
            } else {
                let path = dev::create(options.legacy)?;
                println!("Created {}", path.display());
                dev::next_steps(&path)?;
                Ok(())
            }
        }
        Command::Add {
            command:
                Add::Component {
                    name,
                    language,
                    workspace,
                },
        } => dev::add(&workspace, name, language),
        Command::Build {
            path,
            release,
            offline,
            approve_tools,
            check_cases,
            kit,
        } => match tasks::select(&path, "build", &kit)? {
            _ if check_cases => {
                let root = path.canonicalize()?;
                dev::moonbit::build(&root, &dev::Manifest::read(&root)?, true)?;
                Ok(())
            }
            tasks::Source::Config => {
                let mut req = request("build", path, kit);
                req.release = release;
                execute_kit(req)
            }
            tasks::Source::Embedded => {
                native::build(&path, release, offline, approve_tools, kit.json)
            }
            tasks::Source::Project => {
                println!(
                    "Built {}",
                    dev::build(&path, release, true, offline)?.display()
                );
                Ok(())
            }
        },
        Command::Run {
            named: Some(name), ..
        } => composed::named::replay(&name, false, None),
        Command::Run {
            named: None,
            path,
            headless,
            invocation,
            composed,
            writable,
            offline,
            approve_tools,
            native,
            kit,
        } => {
            if composed.approve_plan.is_some() || composed::is_profile(&path) {
                return composed::run(&path, *composed, headless, native.expect_host.as_deref());
            }
            let mut selectors = kit;
            if invocation.wit_input.is_some() {
                selectors.json = false;
            }
            native.validate_flags()?;
            let source = tasks::select(&path, "run", &selectors)?;
            native.validate(source)?;
            if let Some(input) = invocation.wit_input {
                if source != tasks::Source::Project || !path.is_dir() {
                    bail!("E_WIT_PROFILE: --wit-input requires a custom component project");
                }
                return typed_world::run(&path, offline, &input, invocation.max_fuel);
            }
            match source {
                tasks::Source::Config => {
                    if headless
                        || writable
                        || std::env::args()
                            .any(|arg| arg == "--actions" || arg.starts_with("--actions="))
                    {
                        bail!(
                            "E_CONFIG_FLAGS: legacy --headless/--writable/--actions are not kit grants or profiles"
                        );
                    }
                    execute_kit(request("run", path, selectors))
                }
                tasks::Source::Embedded => {
                    native.run(path, headless, offline, approve_tools, selectors)
                }
                tasks::Source::Project => {
                    legacy_run(path, headless, invocation.actions, writable, offline)
                }
            }
        }
        Command::Dev {
            root,
            kit,
            once,
            offline,
        } => {
            if tasks::select(&root, "dev", &kit)? == tasks::Source::Config {
                tasks::check_config_dev_flags(once, offline)?;
                execute_kit(request("dev", root, kit))
            } else {
                tasks::watch::run(&root, once, offline)
            }
        }
        Command::Inspect {
            root,
            plan,
            snapshot,
            evaluate_config,
            kit,
        } => {
            let mut req = request("inspect", root, kit);
            req.plan = plan;
            req.snapshot = snapshot;
            req.evaluate_config = evaluate_config;
            execute_kit(req)
        }
        Command::Stop {
            instance,
            root,
            target,
            json,
        } => execute_kit(request(
            "stop",
            root,
            KitSelectors {
                instance: Some(instance),
                target,
                json,
                ..Default::default()
            },
        )),
        Command::Restart {
            instance,
            root,
            target,
            trust_local_config,
            json,
        } => execute_kit(request(
            "restart",
            root,
            KitSelectors {
                instance: Some(instance),
                target,
                trust_local_config,
                json,
                ..Default::default()
            },
        )),
        Command::NativeSurface {
            profile_dir,
            instance_id,
            epoch,
        } => loop_host::native_kit::run_surface(loop_host::native_kit::SurfaceOptions {
            profile_dir,
            instance_id,
            epoch,
        }),
        Command::NativeComponent {
            component,
            expected_sha256,
            profile_dir,
            instance_id,
            epoch,
            source,
            writable,
        } => loop_host::native_kit::run_component(loop_host::native_kit::NativeOptions {
            component,
            expected_sha256,
            profile_dir,
            instance_id,
            epoch,
            source,
            writable,
        }),
        Command::Oracle(options) => oracle::execute(options),
        Command::Plugin(options) => plugin::execute(options),
        Command::Toolchain(options) => toolchain_host::execute(options),
        Command::Plan(options) => dag_host::execute_plan(options),
        Command::Dag(options) => dag_host::execute_dag(options),
        Command::Workspace(options) => meta_graph_host::execute(options),
        Command::Cloud { command } => cloud::run(command),
        Command::Ez(options) => ez::run(options),
        Command::Skills { args } => run_skills(args),
    }
}
fn run_skills(args: Vec<String>) -> Result<()> {
    use std::io::Write;
    use std::process::Stdio;
    // Read-only verbs must not materialize even an evaluator tempfile.
    let mut command = std::process::Command::new("bun");
    command
        .args(["--no-install", "--no-env-file", "run", "-"])
        .args(args)
        .env_clear()
        .env("BUN_RUNTIME_TRANSPILER_CACHE_PATH", "0");
    for key in [
        "PATH",
        "SystemRoot",
        "WINDIR",
        "TEMP",
        "TMP",
        "HOME",
        "USERPROFILE",
        "LOCALAPPDATA",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
        .context("Bun is required for offline skill management")?;
    let write = child
        .stdin
        .take()
        .context("skill manager stdin missing")?
        .write_all(include_bytes!("../assets/skills.mjs"));
    if let Err(error) = write {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error.into());
    }
    let status = child.wait()?;
    std::process::exit(status.code().unwrap_or(4));
}
fn legacy_run(
    path: PathBuf,
    headless: bool,
    actions: Vec<String>,
    writable: bool,
    offline: bool,
) -> Result<()> {
    let manifest = if path.is_dir() {
        Some(dev::Manifest::read(&path)?)
    } else {
        None
    };
    if manifest.as_ref().is_some_and(|m| m.runtime.is_some()) {
        bail!("E_WIT_INPUT: custom worlds require --headless --wit-input <call.json>");
    }
    let component = if path.is_dir() {
        dev::build(&path, false, false, offline)?
    } else {
        if offline {
            bail!(
                "--offline applies to Rust source builds; omit it when running a built Component file"
            );
        }
        path.canonicalize().context("component file missing")?
    };
    let rights = if writable || manifest.as_ref().is_some_and(|m| m.grants.writable()) {
        Rights::ReadWrite
    } else {
        Rights::ReadOnly
    };
    let notes = Notes::new("A small note, scoped to this application.", rights);
    if !headless
        && manifest
            .as_ref()
            .is_some_and(|m| m.item_type == "application")
    {
        if manifest.as_ref().is_some_and(|m| m.host == "user") {
            if writable {
                bail!("user-owned hosts set their own grants in host/src/main.rs");
            }
            return dev::run_user_host(&path, &component, offline);
        }
        loop_host::desktop::run(component, notes)
    } else {
        let actions = actions
            .iter()
            .map(|s| parse_action(s))
            .collect::<Result<Vec<_>>>()?;
        tokio::runtime::Runtime::new()?.block_on(async { tokio::select! {
            result=loop_host::headless(component,notes,&actions)=>{for view in result? {println!("{}",serde_json::to_string(&view)?);}Ok(())}
            _=tokio::signal::ctrl_c()=>bail!("cancelled"),
        }})
    }
}
fn parse_action(s: &str) -> Result<Action> {
    Ok(match s {
        "refresh" => Action::Refresh,
        "increment" => Action::Increment,
        "delayed-increment" => Action::DelayedIncrement,
        "read-note" => Action::ReadNote,
        "write-note" => Action::WriteNote,
        _ => bail!("unknown action {s}"),
    })
}
