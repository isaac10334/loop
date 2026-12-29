//! Synchronous core Wasm ABI. One shared scratch area per isolated instance.
#![cfg(all(target_arch = "wasm32", target_os = "unknown"))]
#[cfg(target_feature = "atomics")]
compile_error!("The scratch ABI requires single-threaded Wasm");

use loop_core::host_plan::{
    HostPlanError, InertConfig, ResolutionInputs, canonical_host_json, resolve_host_plan,
};
use loop_core::json::decode_strict_json;
use serde::Deserialize;

const LIMIT: usize = 1 << 20;
static mut BUFFER: [u8; LIMIT] = [0; LIMIT];

#[unsafe(no_mangle)]
pub extern "C" fn hk1_buffer() -> *mut u8 {
    (&raw mut BUFFER).cast()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    config: InertConfig,
    inputs: ResolutionInputs,
}

fn run(op: u32, bytes: &[u8]) -> Result<Vec<u8>, HostPlanError> {
    let value =
        decode_strict_json(bytes).map_err(|e| HostPlanError::new("E_JSON", e.to_string()))?;
    match op {
        0 => canonical_host_json(&value).map(String::into_bytes),
        4 => {
            let report = loop_core::host_plan::bindings::preview(&value)?;
            serde_json::to_vec(&report).map_err(|e| HostPlanError::new("E_ENCODE", e.to_string()))
        }
        3 => {
            loop_core::host_plan::verify_resolved_host_plan(&value)?;
            Ok(b"null".to_vec())
        }
        2 => {
            let config: InertConfig = serde_json::from_value(value)
                .map_err(|e| HostPlanError::new("E_SCHEMA", e.to_string()))?;
            loop_core::host_plan::validate_config(&config)?;
            Ok(b"null".to_vec())
        }
        1 => {
            let Request { config, inputs } = serde_json::from_value(value)
                .map_err(|e| HostPlanError::new("E_SCHEMA", e.to_string()))?;
            // Bound recursive DFS and all-pairs ordering expansion before entering core.
            for t in &config.targets {
                let plugins = t.kit.plugins.iter().chain(t.plugins.iter().flatten());
                let runtime = plugins.clone().flat_map(|p| &p.runtime);
                if plugins.clone().count() > 128
                    || runtime.count() > 128
                    || plugins
                        .map(|p| {
                            p.before.iter().flatten().count() + p.after.iter().flatten().count()
                        })
                        .sum::<usize>()
                        > 256
                {
                    return Err(HostPlanError::new(
                        "E_DATA_BUDGET",
                        "Host graph exceeds Wasm budget",
                    ));
                }
            }
            let plan = resolve_host_plan(&config, &inputs)?;
            serde_json::to_vec(&plan).map_err(|e| HostPlanError::new("E_ENCODE", e.to_string()))
        }
        _ => Err(HostPlanError::new("E_ABI", "Unknown operation")),
    }
}

/// Input at hk1_buffer(); returns signed response length at the same address.
/// Positive = JSON success, negative = JSON {code,message}. No pointers from host.
#[unsafe(no_mangle)]
pub extern "C" fn hk1_call(op: u32, len: usize) -> i32 {
    let ptr = hk1_buffer();
    let result = if len > LIMIT {
        Err(HostPlanError::new("E_INPUT_BYTES", "Request exceeds 1 MiB"))
    } else {
        // SAFETY: bounded static region, no threads or imported callbacks; run owns its output.
        run(op, unsafe { std::slice::from_raw_parts(ptr, len) })
    };
    let (sign, mut bytes) = match result {
        Ok(bytes) => (1, bytes),
        Err(e) => (
            -1,
            serde_json::to_vec(&serde_json::json!({"code":e.code,"message":e.message}))
                .expect("JSON error"),
        ),
    };
    let sign = if bytes.len() > LIMIT {
        bytes = br#"{"code":"E_OUTPUT_BYTES","message":"Response exceeds 1 MiB"}"#.to_vec();
        -1
    } else {
        sign
    };
    // SAFETY: owned vector cannot overlap scratch; prior borrow has ended.
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    sign * bytes.len() as i32
}
