//! Frozen adapter for authored fixed-step Components and scoped recordings.
//! The caller owns artifact selection, build consent and inputs. No source build
//! or package discovery is performed by this crate. A prepared kit holds immutable
//! compiled code. Verification uses a disposable store, never the live run.
mod game_host;
#[cfg(windows)]
pub use game_host::replica::finish_receipt;
pub use game_host::{
    CaptureFlags, MeasureMode, Prepared, ProfileMode, RunOptions, sha256_file, supports,
};
