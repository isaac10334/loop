//! CLI entry for the black-box WIT-boundary oracle runner (`loop oracle`).

use anyhow::{Context, Result, bail};
use clap::Args;
use loop_host::wit_oracle::{
    CalibrationGuest, DEFAULT_MAX_FUEL_PER_CALL, OracleConfig, run_document_oracle,
};
use std::path::PathBuf;

#[derive(Args)]
pub struct Options {
    /// Path to the candidate Wasm Component (`.wasm`) implementing `loop:document-tool@0.1.0`.
    pub component: PathBuf,
    /// Deterministic replay seed for sequence generation.
    #[arg(long, default_value_t = 20261207)]
    pub seed: u64,
    /// Number of sequences to run (sequence 0 covers all required reach states).
    #[arg(long, default_value_t = 3)]
    pub sequences: usize,
    /// Minimum steps per sequence.
    #[arg(long, default_value_t = 14)]
    pub steps: usize,
    /// Maximum Wasmtime fuel allowed per `replace-text` invocation.
    #[arg(long, default_value_t = DEFAULT_MAX_FUEL_PER_CALL)]
    pub max_fuel: u64,
    /// Optional real broken calibration component in `id=path` form (repeatable).
    #[arg(long = "calibration-guest")]
    pub calibration_guests: Vec<String>,
    /// Optional output path to write the structured JSON receipt.
    #[arg(long)]
    pub out: Option<PathBuf>,
    /// Emit the full JSON receipt on stdout instead of a concise text summary.
    #[arg(long)]
    pub json: bool,
}

fn parse_calibration_guest(spec: &str) -> Result<CalibrationGuest> {
    let Some((id, path)) = spec.split_once('=') else {
        bail!("--calibration-guest must use <id>=<path> format, got: {spec}");
    };
    if id.trim().is_empty() || path.trim().is_empty() {
        bail!("--calibration-guest requires non-empty id and path, got: {spec}");
    }
    Ok(CalibrationGuest {
        id: id.trim().to_string(),
        path: PathBuf::from(path.trim()),
    })
}

pub fn execute(options: Options) -> Result<()> {
    if options.sequences == 0 {
        bail!("--sequences must be at least 1");
    }
    let calibration_guests: Vec<CalibrationGuest> = options
        .calibration_guests
        .iter()
        .map(|s| parse_calibration_guest(s))
        .collect::<Result<_>>()?;

    let config = OracleConfig {
        seed: options.seed,
        sequences: options.sequences,
        steps_per_sequence: options.steps,
        max_fuel_per_call: options.max_fuel,
    };

    let rt = tokio::runtime::Runtime::new().context("create tokio runtime")?;
    let receipt = rt.block_on(run_document_oracle(
        &options.component,
        config,
        &calibration_guests,
    ))?;

    let rendered = serde_json::to_string_pretty(&receipt)?;
    if let Some(out) = &options.out {
        if let Some(parent) = out.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("create receipt directory {}", parent.display()))?;
        }
        std::fs::write(out, format!("{rendered}\n"))
            .with_context(|| format!("write receipt {}", out.display()))?;
    }

    if options.json {
        println!("{rendered}");
    } else {
        let caught = receipt.calibrations.iter().filter(|c| c.caught).count();
        println!(
            "WIT oracle [{}] host={} seed={} passed={} steps={} failed={} max_fuel={} calibrations={}/{}",
            receipt.profile,
            receipt.host,
            receipt.seed,
            receipt.passed,
            receipt.summary.total_steps,
            receipt.summary.failed_steps,
            receipt.summary.max_fuel_observed,
            caught,
            receipt.calibrations.len()
        );
        if !receipt.missing_reach_states.is_empty() {
            eprintln!("missing reach states: {:?}", receipt.missing_reach_states);
        }
        for failure in &receipt.failures {
            eprintln!(
                "FAIL seq={} step={} op={} law={}: expected={} actual={}",
                failure.sequence,
                failure.step,
                failure.operation,
                failure.law,
                failure.expected,
                failure.actual
            );
        }
    }

    if !receipt.passed {
        bail!(
            "WIT oracle failed ({} step failures, {} missing reach states)",
            receipt.summary.failed_steps,
            receipt.missing_reach_states.len()
        );
    }
    Ok(())
}
