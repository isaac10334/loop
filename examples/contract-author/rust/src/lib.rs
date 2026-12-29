//! The harness supplies bindings.rs from the exact release in a fresh copy.
include!("bindings.rs");
use sample::palette::colors;

struct Client;

impl Guest for Client {
    #[cfg(not(feature = "owned"))]
    fn run() -> u32 {
        let swatch = colors::open(42);
        colors::value(&swatch) + colors::value(&swatch)
    }

    #[cfg(feature = "owned")]
    fn run() -> u32 {
        colors::value(colors::open(42))
    }
}

export!(Client);
