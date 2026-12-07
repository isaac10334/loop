//! Black-box WIT-boundary oracle tests (`LK-51`).

use loop_host::document_runtime::{DocumentRights, Failure};
use loop_host::wit_oracle::{
    CalibrationGuest, DEFAULT_MAX_FUEL_PER_CALL, ExpectedOutcome, LAW_RETURN_VALUE,
    LAW_TRAP_CONTAINMENT, ORACLE_RECEIPT_SCHEMA_VERSION, OracleConfig, OracleOp, ReferenceModel,
    SplitMix64, generate_sequence, run_builtin_fault_calibrations, run_document_oracle,
};
use std::path::PathBuf;

fn artifact_dir() -> Option<PathBuf> {
    match std::env::var_os("LOOP_DOCUMENT_ARTIFACT_DIR") {
        Some(dir) => Some(PathBuf::from(dir)),
        None => {
            eprintln!("SKIP WIT oracle Component test: set LOOP_DOCUMENT_ARTIFACT_DIR after build");
            None
        }
    }
}

#[test]
fn prng_and_sequence_generation_are_deterministic() {
    let mut a = SplitMix64::new(20261207);
    let mut b = SplitMix64::new(20261207);
    assert_eq!(
        generate_sequence(&mut a, 0, 14),
        generate_sequence(&mut b, 0, 14)
    );
    assert_eq!(
        generate_sequence(&mut a, 1, 14),
        generate_sequence(&mut b, 1, 14)
    );

    let mut c = SplitMix64::new(42);
    assert_ne!(
        generate_sequence(&mut a, 1, 14),
        generate_sequence(&mut c, 1, 14)
    );
}

#[test]
fn builtin_fault_calibrations_catch_all_injected_faults() {
    let verdicts = run_builtin_fault_calibrations(None, None, DEFAULT_MAX_FUEL_PER_CALL);
    assert_eq!(verdicts.len(), 6);
    for v in &verdicts {
        assert!(v.caught, "calibration {} was not caught: {:?}", v.id, v);
        assert!(v.first_violated_law.is_some());
    }
}

#[test]
fn reference_model_tracks_cas_attenuation_and_revocation() {
    let mut model = ReferenceModel::new("hello world");
    let step1 = model.step(&OracleOp::ReplaceText {
        from: "hello".into(),
        to: "loop".into(),
    });
    assert_eq!(
        step1.outcome,
        ExpectedOutcome::Ok("revision=1;source=loop world".into())
    );
    assert_eq!(step1.expected_snapshot.revision, "1");
    assert_eq!(step1.expected_snapshot.source, "loop world");

    let step2 = model.step(&OracleOp::AttenuateRights {
        rights: DocumentRights::VIEWER,
        use_stale_lease: false,
        from: "loop".into(),
        to: "denied".into(),
    });
    assert_eq!(step2.outcome, ExpectedOutcome::Err(Failure::Denied));
    assert_eq!(step2.expected_snapshot.revision, "1");

    let step3 = model.step(&OracleOp::AttenuateRights {
        rights: DocumentRights::EDITOR,
        use_stale_lease: true,
        from: "loop".into(),
        to: "stale".into(),
    });
    assert_eq!(step3.outcome, ExpectedOutcome::Err(Failure::Revoked));

    let step4 = model.step(&OracleOp::MidFlightCasConflict {
        from: "loop".into(),
        to: "raced".into(),
        external_source: "external commit".into(),
    });
    assert!(matches!(
        step4.outcome,
        ExpectedOutcome::Err(Failure::Conflict(ref snap))
            if snap.revision == "2" && snap.source == "external commit"
    ));

    let step5 = model.step(&OracleOp::PermanentRevoke {
        from: "external".into(),
        to: "never".into(),
    });
    assert_eq!(step5.outcome, ExpectedOutcome::Err(Failure::Revoked));
}

#[tokio::test]
async fn native_wit_oracle_verifies_document_component_and_catches_broken_guests() {
    let Some(dir) = artifact_dir() else {
        return;
    };
    let candidate = dir.join("loop_document_guest.wasm");
    let calibrations = vec![
        CalibrationGuest {
            id: "guest-v2".into(),
            path: dir.join("loop_document_guest_v2.wasm"),
        },
        CalibrationGuest {
            id: "runaway".into(),
            path: dir.join("loop_document_runaway_guest.wasm"),
        },
        CalibrationGuest {
            id: "budget".into(),
            path: dir.join("loop_document_budget_guest.wasm"),
        },
    ];
    let config = OracleConfig {
        seed: 20261207,
        sequences: 2,
        steps_per_sequence: 14,
        max_fuel_per_call: DEFAULT_MAX_FUEL_PER_CALL,
    };

    let receipt = run_document_oracle(&candidate, config.clone(), &calibrations)
        .await
        .expect("oracle run should complete");

    assert_eq!(receipt.schema_version, ORACLE_RECEIPT_SCHEMA_VERSION);
    assert_eq!(receipt.host, "wasmtime-native");
    assert!(
        receipt.passed,
        "expected good component to pass oracle; failures={:?} missing_reach={:?} calibrations={:?}",
        receipt.failures, receipt.missing_reach_states, receipt.calibrations
    );
    assert!(receipt.missing_reach_states.is_empty());
    assert!(receipt.summary.total_steps >= 28);
    assert_eq!(receipt.summary.failed_steps, 0);
    assert!(receipt.summary.max_fuel_observed > 0);
    assert!(receipt.summary.max_fuel_observed <= config.max_fuel_per_call);

    // Verify all 6 built-in fault calibrations + 3 real broken components were caught.
    assert_eq!(receipt.calibrations.len(), 9);
    for c in &receipt.calibrations {
        assert!(c.caught, "calibration {} not caught: {:?}", c.id, c);
    }
    let guest_v2 = receipt
        .calibrations
        .iter()
        .find(|c| c.id == "guest-v2")
        .unwrap();
    assert_eq!(
        guest_v2.first_violated_law.as_deref(),
        Some(LAW_RETURN_VALUE)
    );
    let runaway = receipt
        .calibrations
        .iter()
        .find(|c| c.id == "runaway")
        .unwrap();
    assert_eq!(
        runaway.first_violated_law.as_deref(),
        Some(LAW_TRAP_CONTAINMENT)
    );

    // Deterministic replay check: identical seed produces byte-for-byte identical JSON receipt.
    let replay = run_document_oracle(&candidate, config, &calibrations)
        .await
        .expect("replay run should complete");
    assert_eq!(
        serde_json::to_string_pretty(&receipt).unwrap(),
        serde_json::to_string_pretty(&replay).unwrap()
    );
}

#[tokio::test]
async fn native_wit_oracle_rejects_broken_candidate_directly() {
    let Some(dir) = artifact_dir() else {
        return;
    };
    let broken = dir.join("loop_document_guest_v2.wasm");
    let config = OracleConfig {
        seed: 20261207,
        sequences: 1,
        steps_per_sequence: 12,
        max_fuel_per_call: DEFAULT_MAX_FUEL_PER_CALL,
    };
    let receipt = run_document_oracle(&broken, config, &[])
        .await
        .expect("oracle run should complete");
    assert!(!receipt.passed, "broken guest-v2 must fail oracle");
    assert!(receipt.summary.failed_steps > 0);
    assert!(receipt.failures.iter().any(|f| f.law == LAW_RETURN_VALUE));
}
