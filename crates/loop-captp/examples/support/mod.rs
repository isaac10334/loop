use loop_captp::{CapabilityKey, directory::Directory};

// Disposable profile and deterministic clock. Neither accepts inputs.
pub fn publish(dir: &mut Directory, expires_at: u64) {
    for (name, value) in [
        ("loop:node/execution-profile", "wasm32-wasip2;slots=1"),
        ("loop:node/clock", "42"),
    ] {
        let key = CapabilityKey::new(name, "1.0.0").unwrap();
        dir.publish(key, expires_at, move || Ok(value.as_bytes().to_vec()))
            .unwrap();
    }
}
