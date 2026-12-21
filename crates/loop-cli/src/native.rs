//! Bind statically linked kits through HK1. Project files select requirements;
//! only the caller supplies approvals, instance policy and cancellation.
use crate::{KitSelectors, dev, replay_build, tasks::Source};
use anyhow::{Context, Result, ensure};
use loop_core::host_plan::{
    ResolvedHostPlan,
    native::{NativeKit, Platform, launch},
};
use std::path::{Path, PathBuf};

fn coordinator_digest() -> Result<String> {
    use sha2::{Digest, Sha256};
    let mut digest = Sha256::new();
    std::io::copy(
        &mut std::fs::File::open(std::env::current_exe()?)?,
        &mut digest,
    )?;
    Ok(format!("{:x}", digest.finalize()))
}

pub(crate) fn plans<K: NativeKit>(kit: &K) -> Result<[ResolvedHostPlan; 2]> {
    let exe = coordinator_digest()?;
    Ok([
        kit.plan(Platform::Headless, &exe)?,
        kit.plan(Platform::Desktop, &exe)?,
    ])
}

pub(crate) fn start<K: NativeKit, P, T>(
    kit: &K,
    headless: bool,
    expected: Option<&str>,
    policy: P,
    run: impl FnOnce(&K, P) -> Result<T>,
) -> Result<(ResolvedHostPlan, T)> {
    let exe = coordinator_digest()?;
    let platform = if headless {
        Platform::Headless
    } else {
        Platform::Desktop
    };
    let plan = kit.plan(platform, &exe)?;
    let result = launch(
        kit,
        platform,
        &exe,
        expected.unwrap_or(&plan.plan_id),
        policy,
        run,
    )?;
    Ok((plan, result))
}

pub(crate) fn build(
    path: &Path,
    release: bool,
    offline: bool,
    approve_tools: bool,
    json: bool,
) -> Result<()> {
    let (receipt, prepared) = replay_build::prepare_game(path, release, offline, approve_tools)?;
    if json {
        let mut value = serde_json::to_value(receipt)?;
        value["hostPlans"] = serde_json::to_value(plans(&prepared)?)?;
        println!("{value}");
    } else {
        println!(
            "Built {} (sha256: {})\nReceipt: {}",
            receipt.component_path,
            receipt.component_sha256,
            replay_build::build_receipt_path(&path.canonicalize()?).display()
        );
    }
    Ok(())
}

#[derive(clap::Args)]
#[group(id = "native_options")]
pub(crate) struct Options {
    /// Refuse a different HK1 plan (includes coordinator binary, profile, target and application).
    #[arg(long, conflicts_with_all=["config","wit_input"])]
    pub expect_host: Option<String>,
    /// Use a pinned prebuilt replay Component; never invoke the source toolchain.
    #[arg(long, requires="component_sha256",conflicts_with_all=["config","approve_plan","approve_tools","wit_input"])]
    component_file: Option<PathBuf>,
    #[arg(long, requires = "component_file")]
    component_sha256: Option<String>,
    /// Scoped replay / checkpoint identifier (1..=32 ASCII alphanumeric/hyphen/underscore).
    #[arg(long, default_value = "default")]
    scope: String,
    /// Optional pinned brush asset JSON path (defaults to assets/brush.json for game projects).
    #[arg(long)]
    brush: Option<PathBuf>,
    /// Expected SHA-256 hex digest of the pinned brush asset (fails closed on mismatch).
    #[arg(long)]
    brush_sha256: Option<String>,
    /// Optional deterministic input trace JSON path (defaults to assets/trace.json).
    #[arg(long)]
    trace: Option<PathBuf>,
    /// Optional scoped checkpoint JSON to restore before replaying the trace.
    #[arg(long)]
    checkpoint: Option<PathBuf>,
    /// Optional path to write a non-overwriting scoped checkpoint JSON after replay.
    #[arg(long)]
    save_checkpoint: Option<PathBuf>,
    /// Run the native wgpu two-viewport resize/dispose/restart lifecycle smoke test.
    #[arg(long)]
    smoke: bool,
    /// Run the borderless 1920x1080 frame-time tail benchmark (`direct` or `hud`).
    #[arg(long, value_parser = ["direct", "hud"])]
    measure: Option<String>,
    #[command(flatten)]
    capture: Box<loop_replay::CaptureFlags>,
    /// Optional hold duration in milliseconds for headless managed instances (used for stop/sibling checks).
    #[arg(long)]
    hold_ms: Option<u64>,
}
impl Options {
    pub(crate) fn validate_flags(&self) -> Result<()> {
        let c = &self.capture;
        ensure!(
            !(c.profile_authored == Some(loop_replay::ProfileMode::NoCapture)
                && c.sample_every.is_some()),
            "E_PROFILE_MODE: --sample-every requires capture"
        );
        Ok(())
    }
    pub(crate) fn validate(&self, source: Source) -> Result<()> {
        let c = &self.capture;
        if source != Source::Embedded {
            ensure!(
                !c.replica_stdio
                    && c.offscreen.is_none()
                    && !c.screenshot_after_resize
                    && c.record_interaction.is_none()
                    && c.replay_interaction.is_none()
                    && c.screenshot.is_none(),
                "E_CAPTURE_PROJECT: capture requires a replay profile"
            );
            ensure!(
                self.expect_host.is_none()
                    && self.component_file.is_none()
                    && self.brush.is_none()
                    && self.brush_sha256.is_none()
                    && self.trace.is_none()
                    && self.checkpoint.is_none()
                    && self.save_checkpoint.is_none()
                    && !self.smoke
                    && self.measure.is_none()
                    && self.hold_ms.is_none()
                    && self.scope == "default",
                "E_CONFIG_FLAGS: requested options require a native profile"
            );
        }
        Ok(())
    }
    pub(crate) fn run(
        self,
        path: PathBuf,
        headless: bool,
        offline: bool,
        approve_tools: bool,
        kit: KitSelectors,
    ) -> Result<()> {
        let prepared = if let Some(file) = self.component_file {
            let m = dev::Manifest::read(&path)?;
            loop_replay::Prepared::open(
                &file,
                &self.component_sha256.context("missing component pin")?,
                &m.bindings,
            )?
        } else {
            replay_build::prepare_game(&path, false, offline, approve_tools)?.1
        };
        #[cfg(windows)]
        let linked = self.capture.replica_stdio;
        let options = loop_replay::RunOptions {
            project_root: path,
            headless,
            cancelled: dev::cancellation_requested,
            instance: kit.instance.unwrap_or_else(|| {
                if headless {
                    "headless".into()
                } else {
                    "native".into()
                }
            }),
            scope: self.scope,
            brush: self.brush,
            brush_sha256: self.brush_sha256,
            trace: self.trace,
            checkpoint: self.checkpoint,
            save_checkpoint: self.save_checkpoint,
            smoke: self.smoke,
            measure: self.measure.as_deref().map(|m| {
                if m == "direct" {
                    loop_replay::MeasureMode::Direct
                } else {
                    loop_replay::MeasureMode::Hud
                }
            }),
            capture: *self.capture,
            hold_ms: self.hold_ms,
        };
        let (plan, mut receipt) = start(
            &prepared,
            headless,
            self.expect_host.as_deref(),
            options,
            loop_replay::Prepared::run,
        )?;
        receipt["hostPlanId"] = plan.plan_id.into();
        #[cfg(windows)]
        if linked {
            return loop_replay::finish_receipt(receipt);
        }
        if kit.json {
            println!("{receipt}")
        } else {
            println!("{receipt:#}")
        };
        Ok(())
    }
}
