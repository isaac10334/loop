//! Headless recovery diagnostic for a completed runtime_trial.py comparison.
#[cfg(all(windows, feature = "presentation"))]
mod probe;

#[cfg(all(windows, feature = "presentation"))]
fn main() -> anyhow::Result<()> {
    use anyhow::ensure;
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    ensure!(
        args.len() == 3,
        "usage: tidefall_recovery STAGE TRIAL_SHA256 COMPARE"
    );
    probe::run(
        args[0].as_ref(),
        args[1].to_str().unwrap_or_default(),
        args[2].as_ref(),
    )
}

#[cfg(not(all(windows, feature = "presentation")))]
fn main() -> anyhow::Result<()> {
    anyhow::bail!("requires the Windows presentation feature for Instance::launch_on")
}
