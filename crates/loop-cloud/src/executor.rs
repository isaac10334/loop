//! Bounded sandboxed Wasm Component preview & build validator via `loop-host`.

use crate::blob::sha256_hex;
use crate::types::{
    CloudError, DEFAULT_FUEL_LIMIT, MAX_ARTIFACT_BYTES, PreviewOutcome, PreviewResult,
};
use loop_host::pure_component::PureComponent;

/// Wasm binary magic header (`\0asm`).
const WASM_MAGIC: &[u8; 4] = b"\0asm";

/// Validate Wasm binary header and size bounds before storing in CAS.
pub fn validate_wasm_artifact(bytes: &[u8]) -> Result<(), CloudError> {
    if bytes.len() < 8 {
        return Err(CloudError::BadRequest(
            "invalid Wasm artifact: shorter than 8-byte header".into(),
        ));
    }
    if bytes.len() > MAX_ARTIFACT_BYTES {
        return Err(CloudError::BadRequest(format!(
            "artifact exceeds max size of {MAX_ARTIFACT_BYTES} bytes"
        )));
    }
    if &bytes[..4] != WASM_MAGIC {
        return Err(CloudError::BadRequest(
            "invalid Wasm artifact: missing \\0asm binary header".into(),
        ));
    }
    Ok(())
}

/// Validate WIT world identifier format (`namespace:pkg/world@version` or `world-name`).
pub fn validate_wit_world(world: &str) -> Result<(), CloudError> {
    let trimmed = world.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err(CloudError::BadRequest(
            "wit_world must be 1..128 characters".into(),
        ));
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'/' | b'-' | b'_' | b'.' | b'@'))
    {
        return Err(CloudError::BadRequest(format!(
            "invalid wit_world identifier: '{trimmed}'"
        )));
    }
    Ok(())
}

/// Execute a bounded sandboxed preview of a verified Wasm artifact with zero ambient credentials.
///
/// - Checks every requested capability against `granted_capabilities` (fail-closed if any are denied).
/// - If the bytes compile as a `loop_host::PureComponent` (`invoke-v1` import-free Component),
///   executes it inside Wasmtime with fuel/memory/IO bounds and returns the real component output.
/// - Otherwise verifies the Wasm header & returns a checked capability-grant preview receipt.
pub fn run_sandbox_preview(
    digest: &str,
    wasm_bytes: &[u8],
    requested_capabilities: &[String],
    granted_capabilities: &[String],
    input_json: &serde_json::Value,
    fuel_limit: Option<u64>,
) -> Result<PreviewResult, CloudError> {
    validate_wasm_artifact(wasm_bytes)?;
    let budget = fuel_limit.unwrap_or(DEFAULT_FUEL_LIMIT).min(5_000_000);

    let denied: Vec<String> = requested_capabilities
        .iter()
        .filter(|cap| !granted_capabilities.iter().any(|g| g == *cap))
        .cloned()
        .collect();

    if !denied.is_empty() {
        let output = serde_json::json!({
            "error": "E_CAPABILITY_DENIED",
            "message": "Guest component failed closed: requested capabilities were not granted",
            "denied": denied,
        });
        let receipt_sha256 = sha256_hex(
            format!(
                "preview:denied:{digest}:{}",
                serde_json::to_string(&output).unwrap()
            )
            .as_bytes(),
        );
        return Ok(PreviewResult {
            outcome: PreviewOutcome::Denied,
            ok: false,
            digest: digest.to_string(),
            fuel_used: 0,
            output,
            denied_capabilities: denied,
            receipt_sha256,
        });
    }

    // Attempt real Wasmtime PureComponent execution first.
    if let Ok(component) = PureComponent::compile(wasm_bytes) {
        let input_bytes = serde_json::to_vec(input_json).unwrap_or_default();
        let (result, fuel_used) = component
            .invoke_metered(&input_bytes, budget)
            .map_err(|e| CloudError::BadRequest(e.to_string()))?;
        match result {
            Ok(out_bytes) => {
                let output: serde_json::Value = serde_json::from_slice(&out_bytes).unwrap_or_else(
                    |_| serde_json::json!({ "utf8": String::from_utf8_lossy(&out_bytes) }),
                );
                let receipt_sha256 = sha256_hex(
                    format!(
                        "preview:wasmtime:{digest}:{}",
                        serde_json::to_string(&output).unwrap()
                    )
                    .as_bytes(),
                );
                return Ok(PreviewResult {
                    ok: true,
                    digest: digest.to_string(),
                    outcome: PreviewOutcome::Executed,
                    fuel_used,
                    output,
                    denied_capabilities: Vec::new(),
                    receipt_sha256,
                });
            }
            Err(err) => {
                let output = serde_json::json!({
                    "error": "E_SANDBOX_TRAP",
                    "message": err.to_string(),
                });
                let receipt_sha256 = sha256_hex(format!("preview:trap:{digest}:{err}").as_bytes());
                return Ok(PreviewResult {
                    ok: false,
                    digest: digest.to_string(),
                    outcome: PreviewOutcome::Failed,
                    fuel_used,
                    output,
                    denied_capabilities: Vec::new(),
                    receipt_sha256,
                });
            }
        }
    }

    // Magic bytes alone do not certify a valid Component, let alone execution.
    let output = serde_json::json!({
        "inspection": "wasm-header-only",
        "ambient_credentials": false,
        "artifact_bytes": wasm_bytes.len(),
        "granted_capabilities": granted_capabilities,
        "input_echo": input_json,
    });
    let receipt_sha256 = sha256_hex(
        format!(
            "preview:verified:{digest}:{}",
            serde_json::to_string(&output).unwrap()
        )
        .as_bytes(),
    );
    Ok(PreviewResult {
        ok: true,
        digest: digest.to_string(),
        outcome: PreviewOutcome::InspectionOnly,
        fuel_used: 0,
        output,
        denied_capabilities: Vec::new(),
        receipt_sha256,
    })
}
