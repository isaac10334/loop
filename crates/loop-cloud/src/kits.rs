//! Operator-curated kits are distinct from tenant Wasm releases. The package
//! digest covers transport bytes, the manifest digest covers the reviewed kit.
use crate::types::CloudError;
use loop_host::assembly::transport;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub const MAX_UPLOAD: usize = 2 << 20;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KitEntry {
    pub package_sha256: String,
    pub manifest_sha256: String,
    pub size_bytes: usize,
    pub name: String,
    pub version: String,
    pub target: String,
    pub contract: String,
}

impl KitEntry {
    pub fn inspect(bytes: &[u8]) -> Result<Self, CloudError> {
        let invalid = || CloudError::Integrity("invalid kit package".into());
        if bytes.len() > MAX_UPLOAD {
            return Err(invalid());
        }
        let (pins, kit) = transport::inspect(bytes).map_err(|_| invalid())?;
        Ok(Self {
            package_sha256: pins.package_sha256,
            manifest_sha256: pins.manifest_sha256,
            size_bytes: pins.size_bytes,
            name: kit.name,
            version: kit.version,
            target: kit.target,
            contract: kit.contract,
        })
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KitList {
    pub schema: u32,
    pub kits: Vec<KitEntry>,
}

pub fn valid(entries: &[KitEntry]) -> bool {
    let mut seen = HashSet::new();
    let hash = |s: &str| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    };
    entries.len() <= 16
        && entries.iter().all(|e| {
            hash(&e.package_sha256)
                && hash(&e.manifest_sha256)
                && seen.insert(&e.package_sha256)
                && (1..=MAX_UPLOAD).contains(&e.size_bytes)
                && [&e.name, &e.version, &e.target, &e.contract]
                    .iter()
                    .all(|v| {
                        !v.is_empty() && v.len() <= 256 && v.bytes().all(|c| c.is_ascii_graphic())
                    })
        })
}
