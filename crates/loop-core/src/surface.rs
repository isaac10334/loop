//! Portable semantic UI frame and event validation state machine.
//!
//! Mirrors the bounded surface contract in `contracts/ui/wit/surfaces.wit`
//! without Tokio, Wasmtime, or platform UI dependencies.

use crate::json::decode_strict_json;
use serde_json::Value;
use std::collections::{BTreeMap, VecDeque};

/// Maximum UTF-8 byte budget for a single semantic UI frame JSON payload.
pub const FRAME_BYTE_BUDGET: usize = 65_536;

/// Maximum UTF-8 byte budget for a single semantic UI event JSON payload.
pub const EVENT_BYTE_BUDGET: usize = 8_192;

/// Maximum queued unread events retained before rejecting new events.
pub const EVENT_QUEUE_CAPACITY: usize = 16;

/// Maximum safe integer for JSON/JS interoperability (`2^53 - 1`).
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// Failure returned when a frame or event violates semantic surface bounds or
/// monotonic revision/sequence invariants.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct SurfaceError(String);

impl SurfaceError {
    fn msg(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

/// Pure, synchronous semantic surface state machine.
///
/// Async host adapters (such as `loop_host::native_kit::NativeSurface`) wrap
/// this state with their own mutex and notification primitives.
#[derive(Default)]
pub struct SurfaceState {
    revision: Option<u64>,
    sequence: u64,
    controls: BTreeMap<String, Value>,
    events: VecDeque<String>,
    closed: bool,
}

impl SurfaceState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_closed(&self) -> bool {
        self.closed
    }

    pub fn revision(&self) -> Option<u64> {
        self.revision
    }

    pub fn pop_event(&mut self) -> Option<String> {
        self.events.pop_front()
    }

    pub fn close(&mut self) {
        self.closed = true;
        self.events.clear();
    }

    /// Validate a semantic UI frame JSON payload and commit it if its revision
    /// is the exact next monotonic revision (`0`, then `prev + 1`).
    pub fn commit_frame(&mut self, text: &str) -> Result<u64, SurfaceError> {
        let (revision, controls) = validate_frame(text)?;
        if self.closed || revision != self.revision.map_or(0, |r| r + 1) {
            return Err(SurfaceError::msg("closed or stale frame"));
        }
        self.revision = Some(revision);
        self.controls = controls;
        self.events.clear();
        Ok(revision)
    }

    /// Validate a semantic UI event JSON payload against the currently
    /// committed frame, revision, controls, and monotonic sequence, queuing it
    /// on success.
    pub fn submit_event(&mut self, text: &str) -> Result<(), SurfaceError> {
        if text.len() > EVENT_BYTE_BUDGET {
            return Err(SurfaceError::msg("event byte budget"));
        }
        let v: Value =
            decode_strict_json(text.as_bytes()).map_err(|e| SurfaceError::msg(e.to_string()))?;
        let obj = v
            .as_object()
            .ok_or_else(|| SurfaceError::msg("event object"))?;
        if !obj
            .keys()
            .all(|k| ["revision", "sequence", "key", "type", "value"].contains(&k.as_str()))
        {
            return Err(SurfaceError::msg("unknown event field"));
        }
        if self.closed || self.events.len() >= EVENT_QUEUE_CAPACITY {
            return Err(SurfaceError::msg("closed or full event queue"));
        }
        if v["revision"].as_u64() != self.revision {
            return Err(SurfaceError::msg("stale event revision"));
        }
        let seq = v["sequence"]
            .as_u64()
            .filter(|s| *s > self.sequence && *s <= MAX_SAFE_INTEGER)
            .ok_or_else(|| SurfaceError::msg("stale event sequence"))?;
        let key = v["key"]
            .as_str()
            .ok_or_else(|| SurfaceError::msg("event key"))?;
        let kind = self
            .controls
            .get(key)
            .ok_or_else(|| SurfaceError::msg("disabled or unknown event key"))?;
        match (kind["type"].as_str(), v["type"].as_str()) {
            (Some("button"), Some("activate")) => {
                if v.get("value").is_some() {
                    return Err(SurfaceError::msg("activate value"));
                }
            }
            (Some("input" | "select"), Some("change")) => {
                if !v["value"].as_str().is_some_and(|s| s.len() <= 4096) {
                    return Err(SurfaceError::msg("event value"));
                }
            }
            (Some("toggle"), Some("change")) => {
                if !v["value"].is_boolean() {
                    return Err(SurfaceError::msg("toggle value"));
                }
            }
            _ => return Err(SurfaceError::msg("event type mismatch")),
        }
        if kind["type"] == "select"
            && !kind["options"]
                .as_array()
                .is_some_and(|options| options.iter().any(|option| option["value"] == v["value"]))
        {
            return Err(SurfaceError::msg("unknown selection"));
        }
        self.sequence = seq;
        self.events.push_back(text.into());
        Ok(())
    }
}

/// Validate one semantic UI frame JSON string without mutating surface state.
///
/// Returns `(revision, active_controls_by_key)`.
pub fn validate_frame(text: &str) -> Result<(u64, BTreeMap<String, Value>), SurfaceError> {
    if text.len() > FRAME_BYTE_BUDGET {
        return Err(SurfaceError::msg("frame byte budget"));
    }
    let v: Value =
        decode_strict_json(text.as_bytes()).map_err(|e| SurfaceError::msg(e.to_string()))?;
    let obj = v
        .as_object()
        .ok_or_else(|| SurfaceError::msg("frame object"))?;
    if obj.len() != 2 || !obj.contains_key("root") {
        return Err(SurfaceError::msg("frame fields"));
    }
    let revision = v["revision"]
        .as_u64()
        .filter(|r| *r <= MAX_SAFE_INTEGER)
        .ok_or_else(|| SurfaceError::msg("frame revision"))?;
    let mut controls = BTreeMap::new();
    visit_node(&v["root"], 0, &mut 0, &mut BTreeMap::new(), &mut controls)?;
    Ok((revision, controls))
}

fn visit_node(
    v: &Value,
    depth: usize,
    count: &mut usize,
    keys: &mut BTreeMap<String, String>,
    controls: &mut BTreeMap<String, Value>,
) -> Result<(), SurfaceError> {
    *count += 1;
    if *count > 512 || depth > 16 {
        return Err(SurfaceError::msg("node budget"));
    }
    let obj = v
        .as_object()
        .ok_or_else(|| SurfaceError::msg("node object"))?;
    if !obj.keys().all(|k| {
        [
            "key", "type", "label", "text", "value", "disabled", "loading", "tone", "children",
            "options",
        ]
        .contains(&k.as_str())
    }) {
        return Err(SurfaceError::msg("unsupported node field"));
    }
    let key = v["key"]
        .as_str()
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 120
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_:./-".contains(&b))
        })
        .ok_or_else(|| SurfaceError::msg("node key"))?;
    let kind = v["type"]
        .as_str()
        .ok_or_else(|| SurfaceError::msg("node type"))?;
    if ![
        "column", "row", "text", "button", "input", "toggle", "select",
    ]
    .contains(&kind)
    {
        return Err(SurfaceError::msg("unsupported native semantic element"));
    }
    if keys.insert(key.into(), kind.into()).is_some() {
        return Err(SurfaceError::msg("duplicate node key"));
    }
    for name in ["text", "label"] {
        if let Some(t) = v.get(name)
            && !t.as_str().is_some_and(|s| s.len() <= 4096)
        {
            return Err(SurfaceError::msg("node text budget"));
        }
    }
    for name in ["disabled", "loading"] {
        if let Some(b) = v.get(name)
            && !b.is_boolean()
        {
            return Err(SurfaceError::msg("node boolean"));
        }
    }
    if let Some(t) = v.get("tone")
        && !t
            .as_str()
            .is_some_and(|s| ["default", "muted", "danger", "accent"].contains(&s))
    {
        return Err(SurfaceError::msg("node tone"));
    }
    if ["button", "input", "toggle", "select"].contains(&kind) {
        if !v["label"].as_str().is_some_and(|s| !s.trim().is_empty()) {
            return Err(SurfaceError::msg("accessible label required"));
        }
        if v["disabled"] != true && v["loading"] != true {
            controls.insert(key.into(), v.clone());
        }
    }
    if let Some(value) = v.get("value") {
        let valid = (kind == "toggle" && value.is_boolean())
            || (["input", "select"].contains(&kind)
                && value.as_str().is_some_and(|s| s.len() <= 4096));
        if !valid {
            return Err(SurfaceError::msg("node value"));
        }
    }
    if let Some(options) = v.get("options") {
        if kind != "select" {
            return Err(SurfaceError::msg("options only on select"));
        }
        let options = options
            .as_array()
            .ok_or_else(|| SurfaceError::msg("options array"))?;
        if options.len() > 128 {
            return Err(SurfaceError::msg("options budget"));
        }
        for option in options {
            let o = option
                .as_object()
                .ok_or_else(|| SurfaceError::msg("option object"))?;
            let valid = o.len() == 2
                && o.get("value")
                    .and_then(Value::as_str)
                    .is_some_and(|s| s.len() <= 256)
                && o.get("label")
                    .and_then(Value::as_str)
                    .is_some_and(|s| s.len() <= 256);
            if !valid {
                return Err(SurfaceError::msg("option fields"));
            }
        }
    }
    if let Some(children) = v.get("children") {
        if !["row", "column"].contains(&kind) {
            return Err(SurfaceError::msg("leaf children"));
        }
        for child in children
            .as_array()
            .ok_or_else(|| SurfaceError::msg("children array"))?
        {
            visit_node(child, depth + 1, count, keys, controls)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_monotonic_frames_and_selection_events() {
        let mut s = SurfaceState::new();
        assert!(
            s.commit_frame(r#"{"revision":1,"root":{"key":"x","type":"text"}}"#)
                .is_err()
        );
        s.commit_frame(r#"{"revision":0,"root":{"key":"choice","type":"select","label":"Choice","options":[{"value":"allowed","label":"Allowed"}]}}"#)
            .unwrap();
        assert!(
            s.submit_event(
                r#"{"revision":0,"sequence":1,"key":"choice","type":"change","value":"unknown"}"#
            )
            .is_err()
        );
        s.submit_event(
            r#"{"revision":0,"sequence":1,"key":"choice","type":"change","value":"allowed"}"#,
        )
        .unwrap();
        assert!(s.pop_event().is_some());
        assert!(
            s.commit_frame(r#"{"revision":2,"root":{"key":"x","type":"text"}}"#)
                .is_err()
        );
    }
}
