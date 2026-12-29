//! Line-mode terminal client. Only explicit starts create a process. Capture the last
//! 32 KiB per stream, never interpret child output as terminal control sequences.
use super::*;
use loop_host::process_tree::ProcessTree;
use std::{
    io::{self, BufRead, Write},
    process::{Child, Command as Process, Stdio},
    sync::{Arc, Mutex},
    thread::{self, JoinHandle},
};

#[derive(Default)]
struct Tail {
    bytes: Vec<u8>,
    truncated: bool,
}
impl Tail {
    fn append(&mut self, chunk: &[u8]) {
        self.bytes.extend_from_slice(chunk);
        let drop = self.bytes.len().saturating_sub(32768);
        self.truncated |= drop != 0;
        self.bytes.drain(..drop);
    }
    fn show(&self) {
        if self.truncated {
            println!("[earlier output truncated]");
        }
        let text = String::from_utf8_lossy(&self.bytes);
        print!(
            "{}",
            text.chars()
                .filter(|c| !c.is_control() || *c == '\n')
                .collect::<String>()
        );
    }
}

struct Capture {
    tail: Arc<Mutex<Tail>>,
    worker: Option<JoinHandle<()>>,
}
impl Capture {
    fn drain(mut pipe: impl Read + Send + 'static) -> Self {
        let tail = Arc::new(Mutex::new(Tail::default()));
        let copy = Arc::clone(&tail);
        let worker = thread::spawn(move || {
            let mut bytes = [0; 4096];
            while let Ok(n) = pipe.read(&mut bytes) {
                if n == 0 {
                    break;
                }
                copy.lock().unwrap().append(&bytes[..n]);
            }
        });
        Self {
            tail,
            worker: Some(worker),
        }
    }
}
struct Run {
    child: Child,
    tree: Option<ProcessTree>,
    streams: [Capture; 2],
}
impl Run {
    fn start(plan: &Plan) -> Result<Self> {
        let mut cmd = Process::new(std::env::current_exe()?);
        cmd.args(["task", "supervised", &plan.id, "--root"])
            .arg(&plan.root)
            .arg("--expect")
            .arg(plan.digest()?)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if plan.read_only() || plan.provider == COMPONENT {
            cmd.arg("--json");
        }
        if !plan.args.is_empty() {
            cmd.arg("--").args(&plan.args);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        let mut child = cmd.spawn()?;
        let tree = match ProcessTree::attach(&child) {
            Ok(tree) => tree,
            Err(message) => {
                let _ = child.kill();
                let _ = child.wait();
                bail!("{message}");
            }
        };
        let streams = [
            Capture::drain(child.stdout.take().unwrap()),
            Capture::drain(child.stderr.take().unwrap()),
        ];
        let mut run = Self {
            child,
            tree: Some(tree),
            streams,
        };
        run.child.stdin.take().unwrap().write_all(&[1])?;
        Ok(run)
    }
    fn finish(&mut self) {
        if let Some(tree) = self.tree.take() {
            tree.terminate();
            let _ = self.child.wait();
            for stream in &mut self.streams {
                if let Some(worker) = stream.worker.take() {
                    let _ = worker.join();
                }
            }
        }
    }
    fn running(&mut self) -> Result<bool> {
        if self.child.try_wait()?.is_some() {
            self.finish();
        }
        Ok(self.tree.is_some())
    }
    fn logs(&mut self) -> Result<()> {
        if self.running()? {
            println!("running");
        } else {
            println!("{}", self.child.wait()?);
        }
        for stream in &self.streams {
            stream.tail.lock().unwrap().show();
        }
        Ok(())
    }
}
impl Drop for Run {
    fn drop(&mut self) {
        self.finish();
    }
}

fn show(catalog: &Catalog, query: &str) -> Result<()> {
    let mut children = vec![];
    for (i, p) in catalog
        .plans
        .iter()
        .filter(|p| p.id.contains(query))
        .take(20)
        .enumerate()
    {
        let text = format!(
            "{} · {} · {} ({})",
            p.label(),
            p.target,
            p.provider,
            p.provenance
        );
        children.push(json!({"type":"text","key":format!("id{i}"),"text":text}));
        let cost = format!(
            "  {} · requested: {} · granted: none",
            p.cost,
            p.requested.join(",")
        );
        children.push(json!({"type":"text","key":format!("cost{i}"),"text":cost}));
        if let Some(reason) = &p.unavailable {
            children.push(json!({"type":"text","key":format!("why{i}"),"text":reason}));
        }
    }
    if children.is_empty() {
        println!("No matches");
        return Ok(());
    }
    let frame = json!({"revision":0,"root":{"type":"column","key":"tasks","children":children}});
    println!("{}", tui::render_frame_to_tui(&frame.to_string())?);
    Ok(())
}

pub fn browse(root: &Path) -> Result<()> {
    let catalog = Catalog::discover(root)?;
    println!(
        "Binary {:?} / Workspace {:?} · recommended: inspect",
        std::env::current_exe()?,
        catalog.plans[0].root
    );
    println!(
        "Review: loop ez FILE --inspect --json or loop compose APP.loop.toml. Offline help: loop skills show loop-component"
    );
    show(&catalog, "")?;
    println!("/search · help <id> · plan <id> · start · logs · cancel · retry · quit");
    let mut preview = None;
    let mut run: Option<Run> = None;
    let input = io::stdin();
    let mut lines = input.lock().lines();
    loop {
        print!("loop> ");
        io::stdout().flush()?;
        let Some(line) = lines.next() else {
            break;
        };
        let line = line?;
        let key = line.trim();
        if dev::cancellation_requested() {
            break;
        }
        match key {
            "q" | "quit" => break,
            search if search.starts_with('/') => {
                show(&Catalog::discover(root)?, search[1..].trim())?
            }
            "help" => show(&Catalog::discover(root)?, "")?,
            s if s.starts_with("plan ") || s.starts_with("help ") => {
                let help = s.starts_with("help ");
                preview = None;
                let fresh = Catalog::discover(root)?;
                let (id, options) = s[5..]
                    .trim()
                    .split_once(" -- ")
                    .unwrap_or((s[5..].trim(), ""));
                let Some(mut p) = fresh.plans.into_iter().find(|p| p.id == id) else {
                    println!("No matching task");
                    continue;
                };
                if !options.is_empty() {
                    // No shell quoting, paths, writes or arbitrary host flags.
                    let mut args = options.split_ascii_whitespace();
                    let mut valid = !help && p.provider == COMPONENT;
                    while let Some(flag) = args.next() {
                        match flag {
                            "--headless" => (),
                            "--approve-plan" | "--lookup" => {
                                valid &= args.next().is_some_and(|v| !v.starts_with('-'))
                            }
                            _ => valid = false,
                        }
                    }
                    if !valid || !options.split_ascii_whitespace().any(|s| s == "--headless") {
                        println!(
                            "Use plan <component-id> -- --headless --approve-plan SHA [--lookup NODE:KEY=VALUE]"
                        );
                        continue;
                    }
                    p.args = options
                        .split_ascii_whitespace()
                        .map(str::to_owned)
                        .collect();
                }
                if matches!(p.provider.as_str(), TOML | WATCH) {
                    if p.supports_offline {
                        if p.id == "run" && fresh.manifest.is_some_and(|m| m.runtime.is_some()) {
                            println!(
                                "Use loop run --offline --headless --wit-input <call.json> for a custom world"
                            );
                            continue;
                        }
                        p.args.push("--offline".into());
                        if p.id == "run" {
                            p.args.push("--headless".into());
                        }
                    } else {
                        println!("Use the explicit CLI for online builds");
                        continue;
                    }
                }
                if p.provider == DAG_CHECK {
                    println!(
                        "Use task plan {} with an explicit planner pin, trusted cache and changed paths",
                        p.id
                    );
                    continue;
                }
                if let Err(error) = p.bind() {
                    println!("{}", decision::Decision::failure(&error));
                    continue;
                }
                println!("{}", p.preview()?);
                if p.unavailable.is_some() {
                    if p.provider == COMPONENT {
                        println!(
                            "Review loop compose {:?}, then plan {id} -- --headless --approve-plan SHA [--lookup NODE:KEY=VALUE]",
                            p.target
                        );
                    }
                    continue;
                }
                if help {
                    println!("Preview only. Use plan {id} before start.");
                } else {
                    if p.provider == COMPONENT {
                        println!(
                            "Check the profile pin and lookup values. Type start trusted-host or cancel."
                        );
                    } else if matches!(p.provider.as_str(), TOML | WATCH) {
                        println!(
                            "Build scripts have same-user authority. Type start trusted-host to execute offline."
                        );
                    }
                    preview = Some(p);
                }
            }
            "start" | "start trusted-host" | "retry" | "retry trusted-host" => {
                let Some(plan) = &preview else {
                    println!("Plan an available task first");
                    continue;
                };
                if !plan.read_only() && !key.ends_with(" trusted-host") {
                    println!("Explicit trusted-host approval required");
                    continue;
                }
                if let Some(r) = &mut run
                    && r.running()?
                {
                    println!("Cancel the active run first");
                    continue;
                }
                let mut next = Run::start(plan)?;
                if plan.read_only() {
                    next.child.wait()?;
                    next.logs()?;
                } else {
                    println!("Started. Type logs or cancel.");
                }
                run = Some(next);
            }
            "cancel" => {
                preview = None;
                if let Some(r) = &mut run {
                    r.finish();
                }
                println!("Stopped; plan again before another start.");
            }
            "logs" => {
                if let Some(r) = &mut run {
                    r.logs()?;
                } else {
                    println!("No run yet");
                }
            }
            _ => println!("Use /search, help <id>, plan <id>, start, logs, cancel, retry or quit"),
        }
    }
    Ok(())
}
