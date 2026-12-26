//! Trusted-local development tasks. Cargo and JS tools own their dependencies.
pub(crate) mod moonbit;
use anyhow::{Context, Result, bail, ensure};
use clap::{Args, ValueEnum};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::IsTerminal,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

static CANCELLED: AtomicBool = AtomicBool::new(false);
/// Shared invocation cancellation; preserves the existing legacy signal handler.
pub fn cancellation_requested() -> bool {
    CANCELLED.load(Ordering::SeqCst)
}
pub fn install_cancellation() -> Result<()> {
    ctrlc::set_handler(|| CANCELLED.store(true, Ordering::SeqCst))?;
    Ok(())
}

#[derive(Clone, Copy, Debug, ValueEnum, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Language {
    Moonbit,
    Rust,
    Typescript,
}
impl Language {
    pub fn supports_offline(self) -> bool {
        !matches!(self, Self::Typescript)
    }
    fn bindings(self) -> &'static str {
        match self {
            Self::Moonbit => moonbit::BINDINGS,
            Self::Rust => "loopkit:app/application@0.1.0",
            Self::Typescript => "loopkit:app/application-sync@0.1.0",
        }
    }
}
#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum Template {
    Component,
    /// MoonBit task inspector contribution (no host imports).
    Panel,
    /// MoonBit task inspector panel with one borrowed extension slot.
    PanelGroup,
    Desktop,
    /// Native wgpu viewport + keyboard-accessible semantic Loop UI + fixed-step Rust Component + headless replay.
    Game,
}
#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum Host {
    Generated,
    User,
}
#[derive(Args)]
pub struct Create {
    pub path: PathBuf,
    #[arg(long, value_enum)]
    pub template: Option<Template>,
    /// Default: moonbit for headless components; rust for desktop and game.
    #[arg(long, value_enum)]
    pub language: Option<Language>,
    /// Defaults to generated for legacy templates. Games always use the embedded host.
    #[arg(long, value_enum)]
    pub host: Option<Host>,
    #[arg(long)]
    pub yes: bool,
    /// Use a local host checkout instead of the published crate.
    #[arg(long)]
    pub host_source: Option<PathBuf>,
    /// Declarative overlay files, rendered with MiniJinja; no scripts executed.
    #[arg(long)]
    pub template_dir: Option<PathBuf>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub version: u32,
    pub name: String,
    #[serde(rename = "type")]
    pub item_type: String,
    pub source: String,
    pub language: Language,
    pub host: String,
    pub bindings: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_source: Option<PathBuf>,
    pub grants: Grants,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<crate::typed_world::Profile>,
    #[serde(default = "default_host_version")]
    pub host_version: String,
}
fn default_host_version() -> String {
    "0.1.0".into()
}
#[derive(Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Grants {
    Notes { notes: String },
    Mode(String),
}
impl Grants {
    pub fn writable(&self) -> bool {
        matches!(self, Self::Notes { notes } if notes == "read-write")
    }
}
impl Manifest {
    pub fn replay_adapter(&self) -> bool {
        self.runtime.is_none() && loop_replay::supports(&self.bindings)
    }
    pub fn read(dir: &Path) -> Result<Self> {
        Self::parse(&fs::read(dir.join("loop.toml")).context("read loop.toml")?)
    }
    pub fn parse(bytes: &[u8]) -> Result<Self> {
        let m: Self = toml::from_str(std::str::from_utf8(bytes)?).context("parse loop.toml")?;
        m.validate()?;
        Ok(m)
    }
    fn validate(&self) -> Result<()> {
        ensure!(
            self.version == 1,
            "unsupported loop.toml version {}",
            self.version
        );
        validate_name(&self.name)?;
        let parts: Vec<_> = self.host_version.split('.').collect();
        ensure!(
            parts.len() == 3
                && parts
                    .iter()
                    .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())),
            "invalid host_version"
        );
        ensure!(
            matches!(
                self.item_type.as_str(),
                "component" | "application" | "game"
            ),
            "type must be component, application, or game"
        );
        ensure!(
            matches!(self.host.as_str(), "generated" | "user" | "embedded"),
            "host must be generated, user, or embedded"
        );
        ensure!(
            self.source == "component",
            "this schema supports source = component"
        );
        if let Some(profile) = &self.runtime {
            ensure!(
                self.item_type == "component"
                    && self.host == "embedded"
                    && self.host_source.is_none()
                    && self.language.supports_offline(),
                "E_WIT_PROFILE: runtime requires a Rust or MoonBit component, embedded host and no host_source"
            );
            ensure!(
                matches!(&self.grants, Grants::Mode(mode) if mode == "none"),
                "E_WIT_GRANTS: expected grants = \"none\""
            );
            if matches!(self.language, Language::Moonbit) {
                ensure!(
                    moonbit::world(&self.bindings).is_some_and(|world| profile.denies_wasi(world)),
                    "E_MOONBIT_WORLD: expected validator, panel or parent with WASI denied"
                );
            }
            return profile.validate();
        }
        ensure!(
            !matches!(self.language, Language::Moonbit),
            "E_MOONBIT_WORLD: expected a custom [runtime] profile"
        );
        // Old manifests encode a template name as a type. Validate that tag for
        // compatibility only; the exact WIT identity selects the runtime.
        if self.replay_adapter() {
            ensure!(
                self.item_type == "game",
                "E_GAME_HOST: replay bindings require the legacy game manifest"
            );
            ensure!(
                matches!(self.language, Language::Rust),
                "game template requires --language rust (no JS prerequisite)"
            );
            ensure!(
                self.host == "embedded" && self.host_source.is_none(),
                "E_GAME_HOST: game projects require host = embedded without host_source"
            );
        } else {
            ensure!(
                self.item_type != "game",
                "E_GAME_BINDINGS: unsupported replay contract; restore the saved version or supply an explicit .loop.toml application profile"
            );
            ensure!(
                self.host != "embedded",
                "E_GAME_HOST: embedded host requires a game project"
            );
            let expected = self.language.bindings();
            ensure!(
                self.bindings == expected,
                "language requires bindings = {expected}"
            );
        }
        ensure!(
            matches!(&self.grants, Grants::Notes { notes } if matches!(notes.as_str(), "read-only" | "read-write")),
            "notes grant must be read-only or read-write"
        );
        Ok(())
    }
}
fn validate_name(name: &str) -> Result<()> {
    ensure!(
        !name.is_empty()
            && name.len() <= 48
            && name.as_bytes()[0].is_ascii_lowercase()
            && name
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-'),
        "name must start with a-z and contain only a-z, 0-9, hyphen (max 48)"
    );
    ensure!(
        ![
            "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7",
            "com8", "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9"
        ]
        .contains(&name),
        "reserved Windows name"
    );
    Ok(())
}
fn write(path: impl AsRef<Path>, content: impl AsRef<[u8]>) -> Result<()> {
    let path = path.as_ref();
    fs::create_dir_all(path.parent().unwrap())?;
    fs::write(path, content)?;
    Ok(())
}
fn languages(template: Template) -> &'static [Language] {
    match template {
        Template::Component => &[Language::Moonbit, Language::Rust, Language::Typescript],
        Template::Panel | Template::PanelGroup => &[Language::Moonbit],
        Template::Desktop => &[Language::Rust, Language::Typescript],
        Template::Game => &[Language::Rust],
    }
}

pub fn create(mut options: Create) -> Result<PathBuf> {
    if !options.yes && std::io::stdin().is_terminal() {
        if options.template.is_none() {
            options.template = Some(
                match dialoguer::Select::new()
                    .with_prompt("Create")
                    .items([
                        "Game host (native wgpu viewport + semantic Loop UI + fixed-step Rust Component)",
                        "Desktop application (WebView2)",
                        "Component (headless)",
                        "Task inspector panel (MoonBit)",
                        "Task inspector parent panel (MoonBit)",
                    ])
                    .default(0)
                    .interact()?
                {
                    0 => Template::Game,
                    1 => Template::Desktop,
                    2 => Template::Component,
                    3 => Template::Panel,
                    _ => Template::PanelGroup,
                },
            );
        }
        if options.language.is_none()
            && !matches!(
                options.template,
                Some(Template::Game | Template::Panel | Template::PanelGroup)
            )
        {
            let choices = languages(options.template.unwrap());
            let labels: Vec<_> = choices
                .iter()
                .map(|language| match language {
                    Language::Moonbit => "MoonBit (headless WIT validator)",
                    Language::Rust => "Rust (P3 async)",
                    Language::Typescript => "TypeScript (sync component ABI)",
                })
                .collect();
            let choice = dialoguer::Select::new()
                .with_prompt("Language")
                .items(&labels)
                .default(0)
                .interact()?;
            options.language = Some(choices[choice]);
        }
    }
    let template = options.template.unwrap_or(Template::Desktop);
    let language = options.language.unwrap_or(languages(template)[0]);
    let moonbit = matches!(language, Language::Moonbit);
    let panel = matches!(template, Template::Panel | Template::PanelGroup);
    ensure!(
        !panel || moonbit,
        "E_CONFIG_FLAGS: --template panel requires MoonBit"
    );
    if moonbit {
        ensure!(
            (matches!(template, Template::Component) || panel)
                && options.host.is_none()
                && options.host_source.is_none(),
            "E_CONFIG_FLAGS: MoonBit requires --template component or panel with its embedded host; omit --host and --host-source"
        );
    }
    let name = options
        .path
        .file_name()
        .and_then(|s| s.to_str())
        .context("destination needs a name")?
        .to_string();
    validate_name(&name)?;
    ensure!(
        !options.path.exists(),
        "destination exists; refusing overwrite: {}",
        options.path.display()
    );
    let parent = options
        .path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let host_source = options
        .host_source
        .or_else(|| {
            if moonbit {
                None
            } else {
                std::env::var_os("LOOP_HOST_SOURCE").map(PathBuf::from)
            }
        })
        .map(|path| path.canonicalize())
        .transpose()
        .context("host source checkout missing")?;
    if let Some(source) = &host_source {
        ensure!(
            source.join("crates/loop-host/Cargo.toml").is_file(),
            "host source lacks crates/loop-host"
        );
    }
    if matches!(template, Template::Game) {
        ensure!(
            matches!(language, Language::Rust),
            "E_CONFIG_FLAGS: --template game requires --language rust (no JS product prerequisite)"
        );
        ensure!(
            options.host.is_none(),
            "E_CONFIG_FLAGS: --template game uses the embedded host; remove --host"
        );
        ensure!(
            host_source.is_none(),
            "E_CONFIG_FLAGS: --template game uses Loop's embedded native wgpu + headless host; do not pass --host-source"
        );
    }
    let bindings = match template {
        Template::Panel => moonbit::PANEL,
        Template::PanelGroup => moonbit::PARENT,
        Template::Game => "loopkit:game/game-app@0.1.0",
        _ => language.bindings(),
    };
    let m = Manifest {
        version: 1,
        name: name.clone(),
        item_type: match template {
            Template::Game => "game",
            Template::Desktop => "application",
            Template::Component | Template::Panel | Template::PanelGroup => "component",
        }
        .into(),
        source: "component".into(),
        language,
        host: if moonbit || matches!(template, Template::Game) {
            "embedded"
        } else if matches!(options.host, Some(Host::User)) {
            "user"
        } else {
            "generated"
        }
        .into(),
        bindings: bindings.into(),
        host_source,
        runtime: moonbit::world(bindings).map(crate::typed_world::Profile::moonbit),
        grants: if moonbit {
            Grants::Mode("none".into())
        } else {
            Grants::Notes {
                notes: "read-only".into(),
            }
        },
        host_version: env!("CARGO_PKG_VERSION").into(),
    };
    m.validate()?;
    // Stage beside destination: failed generation never exposes a partial workspace.
    let stage = tempfile::Builder::new()
        .prefix(".loop-create-")
        .tempdir_in(parent)?;
    scaffold(stage.path(), &m)?;
    if let Some(overlay) = options.template_dir {
        overlay_files(&overlay, stage.path(), &name, language)?;
    }
    Manifest::read(stage.path())?;
    fs::rename(stage.path(), &options.path)
        .context("publish workspace (destination must be absent)")?;
    Ok(options.path)
}
fn scaffold(dir: &Path, m: &Manifest) -> Result<()> {
    write(dir.join("loop.toml"), toml::to_string_pretty(m)?)?;
    if !matches!(m.language, Language::Moonbit) {
        write(
            dir.join("rust-toolchain.toml"),
            include_str!("../assets/rust-toolchain.toml"),
        )?;
    }
    write(
        dir.join(".gitignore"),
        "**/target/\n**/node_modules/\n**/dist/\n.loop/\n",
    )?;
    if m.replay_adapter() {
        write(
            dir.join("component/wit/game.wit"),
            include_str!("../assets/game.wit"),
        )?;
        write(
            dir.join("component/Cargo.toml"),
            format!(
                "[package]\nname = {:?}\nversion = \"0.1.0\"\nedition = \"2024\"\n[workspace]\n[lib]\ncrate-type = [\"cdylib\"]\n[dependencies]\nwit-bindgen = \"=0.61.1\"\nserde_json = \"=1.0.157\"\n",
                m.name
            ),
        )?;
        write(
            dir.join("component/Cargo.lock"),
            include_str!("../templates/rust-game/Cargo.lock").replacen(
                "name = \"loop-rust-game-starter\"",
                &format!("name = {:?}", m.name),
                1,
            ),
        )?;
        write(
            dir.join("component/src/lib.rs"),
            include_str!("../templates/rust-game/lib.rs"),
        )?;
        write(
            dir.join("assets/brush.json"),
            include_str!("../templates/rust-game/brush.json"),
        )?;
        write(
            dir.join("assets/trace.json"),
            include_str!("../templates/rust-game/trace.json"),
        )?;
        write(
            dir.join("assets/trace-prefix.json"),
            include_str!("../templates/rust-game/trace-prefix.json"),
        )?;
        write(
            dir.join("assets/trace-suffix.json"),
            include_str!("../templates/rust-game/trace-suffix.json"),
        )?;
        write(
            dir.join("README.md"),
            format!(
                "# {}\n\nExternal Rust fixed-step Component game hosted by Loop (no JS prerequisite, no checkout override).\n\n## Supported commands\n\n```powershell\nloop inspect . --json\nloop build . --approve-tools\nloop run .                                              # Native wgpu viewport + semantic Loop UI\nloop run . --headless --scope run-1                     # Headless deterministic replay\nloop run . --offline --headless --scope run-1           # Offline frozen replay\nloop stop native --root . --json                          # Stop one named instance\n```\n",
                m.name
            ),
        )?;
        return Ok(());
    }
    if matches!(m.language, Language::Moonbit) {
        return moonbit::scaffold(dir, &m.bindings);
    }
    write(
        dir.join("component/wit/application.wit"),
        include_str!("../assets/application.wit"),
    )?;
    match m.language {
        Language::Moonbit => unreachable!(),
        Language::Rust => {
            write(
                dir.join("component/Cargo.toml"),
                format!(
                    "[package]\nname = {:?}\nversion = \"0.1.0\"\nedition = \"2024\"\n[workspace]\n[lib]\ncrate-type = [\"cdylib\"]\n[dependencies]\nwit-bindgen = \"=0.61.1\"\nwasip3 = \"=0.8.0\"\n",
                    m.name
                ),
            )?;
            write(
                dir.join("component/Cargo.lock"),
                include_str!("../templates/rust/Cargo.lock").replacen(
                    "name = \"loop-rust-starter\"",
                    &format!("name = {:?}", m.name),
                    1,
                ),
            )?;
            write(
                dir.join("component/src/lib.rs"),
                include_str!("../templates/rust/lib.rs"),
            )?;
        }
        Language::Typescript => {
            write(
                dir.join("component/package.json"),
                r#"{"private":true,"type":"module","dependencies":{"@bytecodealliance/componentize-js":"0.22.0","@bytecodealliance/jco":"1.32.1","typescript":"6.0.2"}}"#,
            )?;
            write(
                dir.join("component/app.ts"),
                include_str!("../templates/typescript/app.ts"),
            )?;
            write(
                dir.join("component/build.mjs"),
                include_str!("../templates/typescript/build.mjs"),
            )?;
            write(
                dir.join("component/tsconfig.json"),
                r#"{"compilerOptions":{"target":"ES2022","module":"NodeNext","moduleResolution":"NodeNext","strict":true,"outDir":"out","skipLibCheck":true,"paths":{"loopkit:app/notes@0.1.0":["./bindings/interfaces/loopkit-app-notes.d.ts"]}},"include":["app.ts","bindings/**/*.d.ts"]}"#,
            )?;
        }
    }
    if m.host == "user" && m.item_type == "application" {
        generate_host(&dir.join("host"), m)?;
    }
    write(
        dir.join("README.md"),
        format!(
            "# {}\n\nInspect `loop task list --root .` before running code. Run `loop run .`; build `loop build .`. Use `loop dev .` to watch the starter sources, or `loop dev . --once` for one preview. Rust projects can add `--offline` after preparing dependencies. Rust uses P3 async; TypeScript uses synchronous component ABI. Edit component sources and rerun.\n\nBuilds are trusted-local: Cargo build scripts and JS tools execute native code. Generated hosts use the versioned loop-host crate unless you set --host-source. The built directory bundle needs neither Cargo nor the Loop CLI.\n",
            m.name
        ),
    )?;
    Ok(())
}
fn overlay_files(source: &Path, target: &Path, name: &str, language: Language) -> Result<()> {
    let env = minijinja::Environment::new();
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        ensure!(!ty.is_symlink(), "template symlinks are unsupported");
        let dest = target.join(entry.file_name());
        if ty.is_dir() {
            fs::create_dir_all(&dest)?;
            overlay_files(&entry.path(), &dest, name, language)?;
        } else {
            let text = fs::read_to_string(entry.path()).context("template files must be UTF-8")?;
            write(
                dest,
                env.render_str(
                    &text,
                    minijinja::context! { name => name, language => language },
                )?,
            )?;
        }
    }
    Ok(())
}
pub fn add(workspace: &Path, name: String, language: Language) -> Result<()> {
    validate_name(&name)?;
    let destination = workspace.join("components").join(&name);
    let m = Manifest::read(workspace)?;
    create(Create {
        path: destination.clone(),
        template: Some(Template::Component),
        language: Some(language),
        host: (!matches!(language, Language::Moonbit)).then_some(Host::Generated),
        yes: true,
        host_source: m
            .host_source
            .filter(|_| !matches!(language, Language::Moonbit)),
        template_dir: None,
    })?;
    // Directory discovery avoids rewriting user-owned manifest text transactionally.
    println!("Added {name}");
    next_steps(&destination)
}

pub fn next_steps(path: &Path) -> Result<()> {
    if matches!(Manifest::read(path)?.language, Language::Moonbit) {
        println!(
            "Next: review {} and prepare the pinned MoonBit SDK before running.",
            path.join("README.md").display()
        );
    } else {
        println!("Next: loop run {}", path.display());
    }
    Ok(())
}

enum Task {
    RustComponent {
        offline: bool,
        artifact: Option<PathBuf>,
    },
    JavaScript,
    Host {
        offline: bool,
    },
}

const RUST_TOOLCHAIN: &str = "1.98.0";

fn prepare_offline_cargo(dir: &Path, args: &mut Vec<&str>) -> Result<()> {
    let lock = dir.join("Cargo.lock");
    ensure!(
        lock.is_file(),
        "offline build requires {}; prepare it on a connected machine with `cargo +{RUST_TOOLCHAIN} generate-lockfile --manifest-path \"{}\"`",
        lock.display(),
        dir.join("Cargo.toml").display(),
    );
    args.push("--frozen");
    Ok(())
}
fn process(
    task: Task,
    program: &str,
    args: &[&str],
    dir: &Path,
    target: Option<&Path>,
) -> Result<()> {
    let (label, offline) = match task {
        Task::RustComponent { offline, .. } => ("Rust -> wasm32-wasip2 + P3", offline),
        Task::JavaScript => ("TypeScript -> component", false),
        Task::Host { offline } => ("native host", offline),
    };
    eprintln!("[trusted-local / {label}] {program} {}", args.join(" "));
    let mut command = Command::new(program);
    command.args(args).current_dir(dir).stdin(Stdio::null());
    command.env("RUSTUP_TOOLCHAIN", RUST_TOOLCHAIN);
    if offline {
        command.env("RUSTUP_AUTO_INSTALL", "0");
    }
    if let Some(target) = target {
        command.env("CARGO_TARGET_DIR", target);
    }
    // A previously built, same-named Wasm file is not evidence that this
    // Cargo invocation emitted it. Capture artifact messages (including fresh
    // cache hits) without blocking the cancellation loop on a full pipe.
    let mut messages = None;
    if let Task::RustComponent {
        artifact: Some(_), ..
    } = &task
    {
        let file = tempfile::tempfile()?;
        command
            .arg("--lib")
            .arg("--message-format=json-render-diagnostics")
            .stdout(file.try_clone()?);
        messages = Some(file);
    }
    let status = wait_for_tool(&mut command, program)?;
    if !status.success() && offline {
        let target = if matches!(task, Task::RustComponent { .. }) {
            " --target wasm32-wasip2"
        } else {
            ""
        };
        bail!(
            "{label} offline Cargo command failed with {status} (see Cargo diagnostics above). For missing tools or dependencies, prepare on a connected machine: `rustup toolchain install {RUST_TOOLCHAIN}{target}` and `cargo +{RUST_TOOLCHAIN} fetch --locked{target} --manifest-path \"{}\"`, or supply the locked dependencies with Cargo vendoring.",
            dir.join("Cargo.toml").display(),
        );
    }
    ensure!(status.success(), "{program} failed with {status}");
    if let (
        Task::RustComponent {
            artifact: Some(wasm),
            ..
        },
        Some(file),
    ) = (task, messages)
    {
        crate::typed_world::check_artifact(file, dir, &wasm)?;
    }
    Ok(())
}
fn wait_for_tool(command: &mut Command, program: &str) -> Result<std::process::ExitStatus> {
    let mut child = command
        .spawn()
        .with_context(|| format!("start {program}; run loop doctor"))?;
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        if CANCELLED.load(Ordering::SeqCst) {
            #[cfg(windows)]
            {
                let _ = Command::new("taskkill")
                    .args(["/PID", &child.id().to_string(), "/T", "/F"])
                    .output();
            }
            let _ = child.kill();
            let _ = child.wait();
            bail!("cancelled {program}");
        }
        std::thread::sleep(Duration::from_millis(80));
    }
}
pub fn build(path: &Path, release: bool, package: bool, offline: bool) -> Result<PathBuf> {
    let dir = path.canonicalize()?;
    let m = Manifest::read(&dir)?;
    ensure!(
        !offline || m.language.supports_offline(),
        "--offline is only supported for Rust and MoonBit source builds"
    );
    let source = dir.join(&m.source);
    let profile = if release { "release" } else { "debug" };
    let wasm = match m.language {
        Language::Moonbit => return moonbit::build(&dir, &m),
        Language::Rust => {
            let mut args = vec!["build", "--target", "wasm32-wasip2"];
            if offline {
                prepare_offline_cargo(&source, &mut args)?;
            }
            if release {
                args.push("--release");
            }
            let artifact = source.join(format!(
                "target/wasm32-wasip2/{profile}/{}.wasm",
                m.name.replace('-', "_")
            ));
            process(
                Task::RustComponent {
                    offline,
                    artifact: m.runtime.as_ref().map(|_| artifact.clone()),
                },
                "cargo",
                &args,
                &source,
                Some(&source.join("target")),
            )?;
            artifact
        }
        Language::Typescript => {
            let args = if source.join("bun.lock").exists() {
                vec!["install", "--frozen-lockfile"]
            } else {
                vec!["install"]
            };
            process(Task::JavaScript, "bun", &args, &source, None)?;
            process(
                Task::JavaScript,
                "bun",
                &[
                    "x",
                    "--no-install",
                    "jco",
                    "types",
                    "wit",
                    "--world-name",
                    "application-sync",
                    "-o",
                    "bindings",
                ],
                &source,
                None,
            )?;
            process(
                Task::JavaScript,
                "bun",
                &["x", "--no-install", "tsc", "-p", "tsconfig.json"],
                &source,
                None,
            )?;
            process(Task::JavaScript, "node", &["build.mjs"], &source, None)?;
            source.join("dist/component.wasm")
        }
    };
    ensure!(
        wasm.is_file(),
        "build succeeded without expected component {}",
        wasm.display()
    );
    if package && m.runtime.is_some() {
        crate::typed_world::verify(&dir, &m, &wasm)?;
    }
    if !package || m.item_type == "component" {
        return Ok(wasm);
    }
    let host_dir = dir.join(if m.host == "user" {
        "host"
    } else {
        ".loop/host"
    });
    if m.host == "generated" {
        generate_host(&host_dir, &m)?;
    }
    ensure!(host_dir.join("Cargo.toml").is_file(), "user host missing");
    let host_target = host_target(&dir, &m);
    let mut args = vec!["build"];
    if offline {
        prepare_offline_cargo(&host_dir, &mut args)?;
    }
    if release {
        args.push("--release");
    }
    process(
        Task::Host { offline },
        "cargo",
        &args,
        &host_dir,
        Some(&host_target),
    )?;
    let executable =
        host_target
            .join(profile)
            .join(format!("{}-host{}", m.name, std::env::consts::EXE_SUFFIX));
    let bundle = dir.join("dist").join(&m.name);
    fs::create_dir_all(bundle.parent().unwrap())?;
    ensure!(
        !bundle.exists(),
        "bundle exists: move/remove {} before packaging again",
        bundle.display()
    );
    let stage = tempfile::Builder::new()
        .prefix(".bundle-")
        .tempdir_in(bundle.parent().unwrap())?;
    fs::copy(
        executable,
        stage
            .path()
            .join(format!("{}{}", m.name, std::env::consts::EXE_SUFFIX)),
    )?;
    fs::copy(wasm, stage.path().join("component.wasm"))?;
    write(
        stage.path().join("README.txt"),
        "Run the executable. --headless runs an interaction check. Windows 11 with WebView2 required for the window. No loop CLI required.\n",
    )?;
    fs::rename(stage.path(), &bundle)?;
    Ok(bundle)
}
fn generate_host(dir: &Path, m: &Manifest) -> Result<()> {
    let dependency = if let Some(source) = &m.host_source {
        if !dir.join("Cargo.lock").exists() && source.join("Cargo.lock").is_file() {
            fs::create_dir_all(dir)?;
            fs::copy(source.join("Cargo.lock"), dir.join("Cargo.lock"))?;
        }
        let path = toml::Value::String(
            source
                .join("crates/loop-host")
                .to_string_lossy()
                .into_owned(),
        )
        .to_string();
        format!("path = {path}")
    } else {
        format!("version = \"={}\"", m.host_version)
    };
    write(
        dir.join("Cargo.toml"),
        format!(
            "[package]\nname = \"{}-host\"\nversion = \"0.1.0\"\nedition = \"2024\"\n[workspace]\n[dependencies]\nloop-host = {{ {dependency}, features = [\"desktop\"] }}\nanyhow = \"1\"\ntokio = {{ version = \"1\", features = [\"rt-multi-thread\"] }}\n[profile.dev]\ndebug = 0\n",
            m.name
        ),
    )?;
    let rights = if m.grants.writable() {
        "ReadWrite"
    } else {
        "ReadOnly"
    };
    write(
        dir.join("src/main.rs"),
        format!(
            r#"use loop_host::{{Action, Notes, Rights}};
fn main() -> anyhow::Result<()> {{
    let args = std::env::args_os().collect::<Vec<_>>();
    let path = if let Some(index) = args.iter().position(|a| a == "--component") {{
        std::path::PathBuf::from(args.get(index + 1).ok_or_else(|| anyhow::anyhow!("--component requires a path"))?)
    }} else {{ std::env::current_exe()?.parent().unwrap().join("component.wasm") }};
    let notes = Notes::new("A small note, scoped to this application.", Rights::{rights});
    if std::env::args().any(|a| a == "--headless") {{
        let views = tokio::runtime::Runtime::new()?.block_on(loop_host::headless(path, notes, &[Action::Refresh, Action::Increment, Action::DelayedIncrement]))?;
        let last = views.last().ok_or_else(|| anyhow::anyhow!("guest returned no views"))?;
        println!("PASS: relocated bundle guest count={{}}", last.count);
        Ok(())
    }} else {{ loop_host::desktop::run(path, notes) }}
}}
"#
        ),
    )?;
    Ok(())
}
fn doctor_header() -> String {
    format!(
        "loop {} | execution: {}-{} | host: Wasmtime 48.0.0",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH
    )
}

pub fn doctor() -> Result<()> {
    println!("{}", doctor_header());
    for (program, args) in [
        ("rustc", vec!["+1.98.0", "--version"]),
        ("cargo", vec!["+1.98.0", "--version"]),
        ("bun", vec!["--version"]),
        ("node", vec!["--version"]),
    ] {
        match Command::new(program).args(args).output() {
            Ok(o) if o.status.success() => {
                println!("{program}: {}", String::from_utf8_lossy(&o.stdout).trim())
            }
            _ => println!("MISSING: {program}; see crates/loop-cli/WINDOWS.md"),
        }
    }
    let out = Command::new("rustup")
        .args(["target", "list", "--installed", "--toolchain", "1.98.0"])
        .output()?;
    if !String::from_utf8_lossy(&out.stdout).contains("wasm32-wasip2") {
        println!("MISSING: rustup target add wasm32-wasip2 --toolchain 1.98.0");
    }
    #[cfg(windows)]
    {
        match wry_version() {
            Ok(v) => println!("WebView2: {v}"),
            Err(e) => println!("MISSING WebView2: {e}"),
        }
    }
    println!(
        "Rust: wasm32-wasip2 target + wit-bindgen 0.61.1 + wasip3 0.8.0; verified mixed P2/P3 async.\nTypeScript: ComponentizeJS 0.22.0 sync ABI only; P3 async-world generation panics.\nSupported: loopkit:app/application and application-sync dispatch contracts.\nNative compilation requires MSVC Build Tools on Windows. Builds are trusted-local.\nGenerated hosts use loop-host from crates.io; --host-source / LOOP_HOST_SOURCE overrides this for local development."
    );
    Ok(())
}
pub fn run_user_host(path: &Path, component: &Path, offline: bool) -> Result<()> {
    let m = Manifest::read(path)?;
    let dir = path.join("host");
    let mut args = vec!["run"];
    if offline {
        prepare_offline_cargo(&dir, &mut args)?;
    }
    args.extend([
        "--",
        "--component",
        component.to_str().context("non-UTF-8 component path")?,
    ]);
    process(
        Task::Host { offline },
        "cargo",
        &args,
        &dir,
        Some(&host_target(&path.canonicalize()?, &m)),
    )
}
fn host_target(dir: &Path, m: &Manifest) -> PathBuf {
    m.host_source
        .as_ref()
        .map(|p| p.join("target"))
        .unwrap_or_else(|| dir.join(".loop/target"))
}
#[cfg(windows)]
fn wry_version() -> Result<String> {
    loop_host::desktop::webview_version()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn doctor_reports_compiled_package_version() {
        assert_eq!(
            doctor_header(),
            format!(
                "loop {} | execution: {}-{} | host: Wasmtime 48.0.0",
                env!("CARGO_PKG_VERSION"),
                std::env::consts::OS,
                std::env::consts::ARCH
            )
        );
    }
    #[test]
    fn registry_host_is_portable_and_pinned() -> Result<()> {
        let stage = tempfile::tempdir()?;
        let m = Manifest {
            version: 1,
            name: "test-app".into(),
            item_type: "application".into(),
            source: "component".into(),
            language: Language::Rust,
            host: "user".into(),
            bindings: "loopkit:app/application@0.1.0".into(),
            host_source: None,
            runtime: None,
            grants: Grants::Notes {
                notes: "read-only".into(),
            },
            host_version: "0.1.0".into(),
        };
        scaffold(stage.path(), &m)?;
        let loaded = Manifest::read(stage.path())?;
        assert!(loaded.host_source.is_none());
        assert_eq!(loaded.host_version, "0.1.0");
        let cargo = fs::read_to_string(stage.path().join("host/Cargo.toml"))?;
        assert!(cargo.contains("version = \"=0.1.0\""));
        assert!(!cargo.contains("path ="));
        assert!(stage.path().join("component/wit/application.wit").is_file());
        Ok(())
    }
    #[test]
    fn reject_unsafe_names() {
        for name in ["../x", "CON", "con", "a/b", "a b", "", "1app", "a.exe"] {
            assert!(validate_name(name).is_err(), "{name}");
        }
    }
}
