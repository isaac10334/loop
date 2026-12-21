wit_bindgen::generate!({ world: "provider", path: "../wit", generate_all });

use exports::filter::tones::palette::{Guest, GuestPreset, Problem, Tint};
use loopkit::runtime::lookup;
use std::cell::Cell;

struct Provider;
struct Preset(String);

thread_local! {
    static RETIRED: Cell<u32> = const { Cell::new(0) };
}

impl Guest for Provider {
    type Preset = Preset;

    fn retired() -> u32 {
        RETIRED.get()
    }
}

impl GuestPreset for Preset {
    fn new(key: String) -> Self {
        Self(key)
    }

    fn resolve(&self) -> Result<Tint, Problem> {
        let value = lookup::get(&self.0).map_err(Problem::Unavailable)?;
        let exposure = u8::try_from(value).map_err(|_| Problem::OutOfRange(value))?;
        Ok(tint(exposure))
    }
}

impl Drop for Preset {
    fn drop(&mut self) {
        RETIRED.set(RETIRED.get().wrapping_add(1));
    }
}

export!(Provider);

#[test]
fn counts_retirements_not_constructions() {
    let a = Preset::new("first".into());
    let b = Preset::new("second".into());
    assert_eq!(Provider::retired(), 0);
    drop(b);
    assert_eq!(Provider::retired(), 1);
    drop(a);
    assert_eq!(Provider::retired(), 2);
}
