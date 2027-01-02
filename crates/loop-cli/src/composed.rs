//! CLI adapter for a pinned, local Component assembly. Never consult executable config.
use crate::decision::Decision;
use anyhow::{Context, Result, ensure};
use loop_host::{
    profile::Linked,
    runtime::{Grants, Instance, schedule::Schedule},
};
use serde_json::json;
use std::{
    collections::BTreeMap,
    io::Write,
    path::{Path, PathBuf},
};

pub mod named;

#[derive(clap::Args, Default)]
pub struct Options {
    /// Approve the exact SHA-256 of a reviewed .loop.toml profile and its pins.
    #[arg(long, conflicts_with_all=["actions","wit_input","writable","config","target","instance","profile","port","remember_here","use_remembered","trust_local_config","approve_tools","scope","brush","brush_sha256","trace","checkpoint","save_checkpoint","smoke","measure","screenshot","hold_ms","offscreen","record_interaction","replay_interaction","replica_stdio","capture_ticks","capture_hud","trace_sha256","record_frames","sample_every","input_script","profile_authored","profile_1080p","pace_120hz","interaction_sha256"])]
    pub approve_plan: Option<String>,
    /// Authorize the pinned GPU program for exactly this importing Component ID.
    #[arg(long, requires = "approve_plan")]
    gpu_for: Option<String>,
    /// Supply a read-only integer entry to a single importer: NODE:KEY=VALUE.
    #[arg(long, requires = "approve_plan")]
    lookup: Vec<String>,
    /// Write the final unpadded RGBA8 capture to a new file.
    #[arg(long, requires_all=["approve_plan","gpu_for","headless"])]
    rgba: Option<PathBuf>,
    /// Number of frames, unpaced when headless. Windowed runs default to open-ended.
    #[arg(long, requires="approve_plan",value_parser=clap::value_parser!(u32).range(1..=100000))]
    frames: Option<u32>,
    /// Native window target cadence. Reported presents are not confirmed scanout.
    #[arg(long, requires = "approve_plan", conflicts_with = "headless")]
    target_hz: Option<u32>,
    /// Exclude these initial windowed frames from timing distributions.
    #[arg(long, requires = "approve_plan", conflicts_with = "headless")]
    warmup_frames: Option<u64>,
    /// Synchronously read back every Nth windowed frame, including warmup.
    #[arg(long,requires_all=["approve_plan","gpu_for"],conflicts_with="headless",value_parser=clap::value_parser!(u64).range(1..))]
    capture_every: Option<u64>,
    /// Sample GPU pass times asynchronously when timestamps are available.
    #[arg(long, requires_all=["approve_plan","gpu_for"], conflicts_with_all=["rgba","capture_every"])]
    gpu_timing: bool,
    /// Request the output-sized window and raw present intervals for 2..=16384 scheduled frames without warmup.
    #[arg(long, requires_all=["approve_plan","gpu_for","frames"], conflicts_with_all=["headless","capture_every","exercise_surface"])]
    measure_presentation: bool,
    /// Request a native resize and inject a key and pointer in a finite windowed run.
    #[arg(long, requires_all=["approve_plan","frames"], conflicts_with="headless")]
    exercise_surface: bool,
    /// Application-defined keys for tick zero. Desktop schedules require --frames.
    #[arg(long, requires = "approve_plan", conflicts_with = "exercise_surface")]
    key: Vec<String>,
    /// Repeat INDEX:KEY for each held tick at 120 Hz. Omission releases the key.
    #[arg(long, requires = "approve_plan", conflicts_with = "exercise_surface")]
    key_at: Vec<String>,
    /// Require the exact inputTrace.sha256 for this finite key schedule.
    #[arg(long, requires = "approve_plan")]
    expect_input: Option<String>,
    /// Pass up to 256 KiB of application-owned checkpoint bytes to the first frame.
    #[arg(long, requires = "approve_plan")]
    restore_state: Option<PathBuf>,
    /// Save the final successful application response to a new file.
    #[arg(long, requires = "approve_plan")]
    write_state: Option<PathBuf>,
}

impl Options {
    /// Preview the existing launch policy without instantiating or saving consent.
    pub(super) fn check_bindings(&self, linked: &Linked, pin: &str) -> Result<()> {
        let policy = grants(self.gpu_for.clone(), self.lookup.clone(), None, None)?;
        Instance::check_grants(linked, pin, &policy)
    }
}

pub fn is_profile(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.ends_with(".loop.toml"))
}
fn read_state(path: PathBuf) -> Result<Vec<u8>> {
    use std::io::Read;
    let file = std::fs::File::open(path)?;
    ensure!(file.metadata()?.is_file(), "E_STATE_FILE");
    let mut bytes = Vec::new();
    file.take((256 << 10) + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 256 << 10, "E_STATE_LIMIT");
    Ok(bytes)
}

fn create(path: &Path, data: &[u8]) -> Result<()> {
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    file.write_all(data)?;
    file.as_file().sync_all()?;
    ensure!(!crate::dev::cancellation_requested(), "E_FRAME_CANCELLED");
    file.persist_noclobber(path)
        .with_context(|| format!("E_OUTPUT: create {}", path.display()))?;
    Ok(())
}

// Bind browser reflection to the same immutable bytes that passed native
// validation. The consumer independently pins the complete linker receipt.
fn gpu_receipt(linked: &Linked) -> Result<Option<serde_json::Value>> {
    use loop_host::runtime::graphics::{Budget, Pipeline, Program};
    let Some(bytes) = linked.program() else {
        return Ok(None);
    };
    let program: Program = serde_json::from_slice(bytes)?;
    let resident = program.validate(Budget::default())?;
    Instance::inspect_gpu(linked)?;
    let pipelines: Vec<_> = program
        .pipelines
        .iter()
        .zip(program.workgroup_sizes()?)
        .map(|(pipeline, size)| match pipeline {
            Pipeline::Compute { entry, .. } => {
                json!({"kind":"compute","entry":entry,"workgroupSize":size})
            }
            Pipeline::Render {
                vertex, fragment, ..
            } => json!({"kind":"render","vertex":vertex,"fragment":fragment}),
        })
        .collect();
    Ok(Some(json!({
        "programSha256": linked.profile().program.as_ref().context("E_PROGRAM_PIN")?.sha256,
        "requiredFeatures": [],
        "residentBytes": resident,
        "pipelines": pipelines,
    })))
}

pub fn inspect(path: &Path, output: Option<&Path>) -> Result<()> {
    let linked = Linked::load(path)?;
    let gpu = gpu_receipt(&linked)?;
    if let Some(path) = output {
        create(path, linked.component())?;
    }
    println!(
        "{}",
        Decision::Inspected.report(json!({"gpu":gpu,"profile":linked.profile(),"sha256":linked.sha256(),"componentSha256":linked.component_sha256(),"bytes":linked.component().len(),"executed":false,"hostPlans":crate::native::plans(&linked)?}))
    );
    Ok(())
}

fn grants(
    gpu: Option<String>,
    values: Vec<String>,
    pointer: Option<String>,
    controllers: Option<String>,
) -> Result<Grants> {
    let mut lookup = None;
    for value in values {
        let (node, entry) = value
            .split_once(':')
            .context("E_LOOKUP: expected NODE:KEY=VALUE")?;
        let (key, number) = entry
            .split_once('=')
            .context("E_LOOKUP: expected NODE:KEY=VALUE")?;
        ensure!(
            !node.is_empty() && (1..=256).contains(&key.len()),
            "E_LOOKUP: invalid node/key"
        );
        let (owner, entries) = lookup.get_or_insert_with(|| (node.to_owned(), BTreeMap::new()));
        ensure!(
            owner == node
                && entries
                    .insert(key.to_owned(), number.parse::<u32>()?)
                    .is_none(),
            "E_LOOKUP: duplicate key or multiple importers"
        );
    }
    Ok(Grants {
        gpu,
        lookup,
        pointer,
        controllers,
    })
}

pub fn run(path: &Path, options: Options, headless: bool, expected: Option<&str>) -> Result<()> {
    ensure!(is_profile(path), "E_PROFILE_PATH: supply a .loop.toml file");
    let approved = options
        .approve_plan
        .as_deref()
        .context(
            "E_PROFILE_APPROVAL: inspect with loop compose, then supply --approve-plan SHA256",
        )?
        .to_owned();
    // A profile hash alone does not pin operator consent to desktop input grants.
    launch(
        Linked::load(path)?,
        approved,
        options,
        headless,
        expected,
        None,
    )
}

fn launch(
    linked: Linked,
    approved: String,
    options: Options,
    headless: bool,
    expected: Option<&str>,
    input: Option<named::InputApproval>,
) -> Result<()> {
    let frames = options.frames.unwrap_or(1);
    let schedule = if options.key.is_empty() && options.key_at.is_empty() {
        ensure!(
            options.expect_input.is_none(),
            "E_INPUT_TRACE: supply --key or --key-at"
        );
        None
    } else {
        ensure!(
            headless || options.frames.is_some(),
            "E_INPUT_SCHEDULE: desktop requires --frames"
        );
        let mut samples: Vec<_> = options.key.into_iter().map(|key| (0, key)).collect();
        for value in options.key_at {
            let (tick, key) = value
                .split_once(':')
                .context("E_KEY_AT: expected INDEX:KEY")?;
            samples.push((
                tick.parse::<u64>().context("E_KEY_AT: invalid tick")?,
                key.to_owned(),
            ));
        }
        Some(Schedule::new(
            frames.into(),
            samples,
            options.expect_input.as_deref(),
        )?)
    };
    let grants = grants(
        options.gpu_for,
        options.lookup,
        input.as_ref().and_then(|p| p.pointer.clone()),
        input.as_ref().and_then(|p| p.controllers.clone()),
    )?;
    let mut checkpoint = options.restore_state.map(read_state).transpose()?;
    if !headless {
        #[cfg(not(windows))]
        anyhow::bail!("E_PROFILE_MODE: native presentation requires Windows, use --headless");
        #[cfg(windows)]
        {
            use loop_host::presentation;
            let (plan, (report, intervals)) =
                crate::native::start(&linked, false, expected, grants, |linked, grants| {
                    let window = presentation::Options {
                        max_frames: options.frames.map(u64::from),
                        target_hz: options.target_hz.unwrap_or(120),
                        warmup_frames: options.warmup_frames.unwrap_or(0),
                        capture_every: options.capture_every,
                        gpu_timing: options.gpu_timing,
                        scripted: options.exercise_surface,
                        schedule,
                        cancelled: Some(Box::new(move || {
                            crate::dev::cancellation_requested()
                                || input.as_ref().is_some_and(|p| (p.revoked)())
                        })),
                        checkpoint,
                        ..Default::default()
                    };
                    if options.measure_presentation {
                        presentation::measure(linked, &approved, grants, window)
                    } else {
                        presentation::run(linked, &approved, grants, window)
                            .map(|r| (r, Vec::new()))
                    }
                })?;
            ensure!(
                report.exit != "cancelled" && !crate::dev::cancellation_requested(),
                "E_FRAME_CANCELLED"
            );
            ensure!(
                report.input_trace.is_none() || report.exit == "frame-limit",
                "E_INPUT_SCHEDULE: incomplete run"
            );
            ensure!(report.presented != 0, "E_FRAME_EMPTY: no presented frame");
            if let Some(output) = options.write_state {
                create(&output, &report.last_response)?;
            }
            let mut result = json!({"hostPlanId":plan.plan_id,"sha256":linked.sha256(),"componentSha256":linked.component_sha256(),"presentation":report});
            if options.measure_presentation {
                result["presentIntervalsNs"] = json!(intervals);
            }
            println!("{}", Decision::Invoked.report(result));
            return Ok(());
        }
    }
    let (plan, mut instance) =
        crate::native::start(&linked, true, expected, grants, |linked, grants| {
            if options.gpu_timing {
                Instance::launch_with_gpu_timing(linked, &approved, grants)
            } else {
                Instance::launch(linked, &approved, grants)
            }
        })?;
    let mut response = vec![];
    for _ in 0..frames {
        let mut input = instance.input();
        if let Some(schedule) = &schedule {
            schedule.apply(&mut input)?;
        }
        input.checkpoint = checkpoint.take();
        response = instance.frame_with_cancel(&input, crate::dev::cancellation_requested)?;
    }
    let timing = instance.finish_gpu_timing_with_pending()?;
    if let Some(output) = options.rgba {
        let pixels = instance.capture()?;
        ensure!(!crate::dev::cancellation_requested(), "E_FRAME_CANCELLED");
        create(&output, &pixels)?;
    }
    ensure!(!crate::dev::cancellation_requested(), "E_FRAME_CANCELLED");
    if let Some(output) = options.write_state {
        create(&output, &response)?;
    }
    let mut report = json!({
        "hostPlanId":plan.plan_id,
        "sha256":linked.sha256(),
        "componentSha256":linked.component_sha256(),
        "frames":frames,
        "response":response,
        "gpu":instance.graphics().map(|g|json!({"adapter":g.adapter(),"stats":g.stats()}))
    });
    if let Some(schedule) = schedule {
        report["inputTrace"] = json!(schedule.delivery(frames.into()));
    }
    if let Some((timing, pending)) = timing {
        report["gpuTiming"] = json!(timing);
        report["gpuTiming"]["pendingSamples"] = json!(pending);
    }
    println!("{}", Decision::Invoked.report(report));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn measure_presentation_requires_a_finite_desktop_gpu_run() {
        use clap::Parser;
        let parse = |args: &[&str]| {
            let mut run = vec![
                "loop",
                "run",
                "app.loop.toml",
                "--measure-presentation",
                "--approve-plan",
                "pin",
            ];
            run.extend_from_slice(args);
            crate::Cli::try_parse_from(run)
        };
        assert!(parse(&["--frames", "3"]).is_err());
        assert!(parse(&["--gpu-for", "app"]).is_err());
        for extra in [
            &["--headless"][..],
            &["--capture-every", "1"],
            &["--exercise-surface"],
        ] {
            let mut args = vec!["--gpu-for", "app", "--frames", "3"];
            args.extend_from_slice(extra);
            assert!(parse(&args).is_err());
        }
        assert!(
            parse(&[
                "--gpu-for",
                "app",
                "--frames",
                "3",
                "--gpu-timing",
                "--key-at",
                "1:KeyE"
            ])
            .is_ok()
        );
    }

    #[test]
    fn gpu_timing_requires_an_approved_gpu_run_without_capture() {
        use clap::Parser;
        let parse = |args: &[&str]| {
            let mut run = vec!["loop", "run", "app.loop.toml", "--approve-plan", "pin"];
            run.extend_from_slice(args);
            crate::Cli::try_parse_from(run).map(|cli| {
                let crate::Command::Run { composed, .. } = cli.command else {
                    unreachable!()
                };
                composed.gpu_timing
            })
        };
        assert!(!parse(&["--gpu-for", "app"]).unwrap());
        assert!(parse(&["--gpu-for", "app", "--gpu-timing"]).unwrap());
        assert!(parse(&["--gpu-for", "app", "--gpu-timing", "--headless"]).unwrap());
        assert!(parse(&["--gpu-timing"]).is_err());
        assert!(parse(&["--gpu-for", "app", "--gpu-timing", "--capture-every", "1"]).is_err());
        assert!(
            parse(&[
                "--gpu-for",
                "app",
                "--gpu-timing",
                "--headless",
                "--rgba",
                "out"
            ])
            .is_err()
        );
    }

    #[test]
    fn published_state_is_complete_and_cannot_overwrite() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let output = directory.path().join("response.bin");
        create(&output, b"first")?;
        assert!(create(&output, b"second").is_err());
        assert_eq!(std::fs::read(output)?, b"first");
        assert_eq!(directory.path().read_dir()?.count(), 1);
        Ok(())
    }
    #[test]
    fn lookup_grants_cannot_merge_principals_or_overwrite_entries() {
        for bad in ["other:x=2", "one:x=2", "one:=1", "one:key=-1"] {
            assert!(grants(None, vec!["one:x=1".into(), bad.into()], None, None).is_err());
        }
        let g = grants(None, vec!["one:x=1".into(), "one:y=2".into()], None, None).unwrap();
        assert_eq!(g.lookup.unwrap().1["y"], 2);
    }
}
