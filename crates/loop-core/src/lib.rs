//! Portable, deterministic micro-kernel primitives for Loop.
//!
//! `loop-core` owns pure nominal identity validation, object-capability host
//! lifecycle state, document CAS policy, strict duplicate-key-rejecting JSON
//! decoding, and semantic UI frame/event validation. It intentionally excludes
//! Tokio, Wasmtime, Wry/Tao, and OS/process I/O so it remains `wasm32`-clean.

pub mod attenuation;
pub mod capability;
pub mod document;
pub mod host_plan;
pub mod json;
pub mod meta_graph;
pub mod selection;
pub mod surface;
pub mod task_dag;
pub mod toolchain;
pub mod workspace;
pub mod workspace_preview;
