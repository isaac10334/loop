//! Trusted provider. Each preset holds a key, not a copy of the grant.
pub struct Preset(pub String);

impl Preset {
    pub fn resolve(&self, lookup: impl FnOnce(&str) -> Option<u8>) -> Option<[u8; 3]> {
        let level = lookup(&self.0)?;
        Some([level, level / 2, 0])
    }
}
