//! Frozen adapter for authored fixed-step Components and scoped recordings.
//! The caller owns artifact selection, build consent and inputs. No source build
//! or package discovery is performed by this crate. A successful prepare validates
//! a disposable store, then retains only immutable code for fresh runs.
mod game_host;
#[cfg(windows)]
pub use game_host::replica::finish_receipt;
pub use game_host::{
    CaptureFlags, MeasureMode, Prepared, ProfileMode, RunOptions, sha256_file, supports,
};
