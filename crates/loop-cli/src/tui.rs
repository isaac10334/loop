//! Dependency-free Terminal UI renderer and keyboard session for Loop semantic UI frames.
//!
//! Validates incoming frames with `loop_core::surface::validate_frame`, matching
//! the `contracts/ui/wit/surfaces.wit` schema used by `@loop-kit/host-browser`.

use anyhow::{Context, Result};
use loop_core::surface::validate_frame;
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// Validate a semantic UI frame JSON payload and render it to a Unicode TUI string.
pub fn render_frame_to_tui(frame_json: &str) -> Result<String> {
    let session = TuiSession::new(frame_json)?;
    session.render()
}

/// Interactive TUI session tracking the current validated frame, focus index,
/// and monotonic event sequence for semantic UI event dispatch.
#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct TuiSession {
    revision: u64,
    sequence: u64,
    frame: Value,
    controls: BTreeMap<String, Value>,
    focusable_keys: Vec<String>,
    focused_index: usize,
}

#[allow(dead_code)]
impl TuiSession {
    /// Validate `frame_json` and construct a new `TuiSession` focused on the first
    /// enabled interactive control (if any).
    pub fn new(frame_json: &str) -> Result<Self> {
        let (revision, controls) =
            validate_frame(frame_json).context("invalid semantic UI frame")?;
        let frame: Value =
            serde_json::from_str(frame_json).context("failed to parse validated frame JSON")?;
        let mut focusable_keys = Vec::new();
        collect_focusable_keys(&frame["root"], &controls, &mut focusable_keys);
        Ok(Self {
            revision,
            sequence: 0,
            frame,
            controls,
            focusable_keys,
            focused_index: 0,
        })
    }

    /// Validate and replace the current frame, preserving focus on the same key
    /// when it remains focusable.
    #[allow(dead_code)]
    pub fn update_frame(&mut self, frame_json: &str) -> Result<()> {
        let prev_key = self.focused_key().map(str::to_owned);
        let (revision, controls) =
            validate_frame(frame_json).context("invalid semantic UI frame")?;
        let frame: Value =
            serde_json::from_str(frame_json).context("failed to parse validated frame JSON")?;
        let mut focusable_keys = Vec::new();
        collect_focusable_keys(&frame["root"], &controls, &mut focusable_keys);

        let focused_index = prev_key
            .and_then(|k| focusable_keys.iter().position(|item| item == &k))
            .unwrap_or(0);

        self.revision = revision;
        self.frame = frame;
        self.controls = controls;
        self.focusable_keys = focusable_keys;
        self.focused_index = focused_index;
        Ok(())
    }

    #[allow(dead_code)]
    pub fn revision(&self) -> u64 {
        self.revision
    }

    #[allow(dead_code)]
    pub fn focused_index(&self) -> usize {
        self.focused_index
    }

    pub fn focused_key(&self) -> Option<&str> {
        self.focusable_keys
            .get(self.focused_index)
            .map(String::as_str)
    }

    #[allow(dead_code)]
    pub fn focusable_keys(&self) -> &[String] {
        &self.focusable_keys
    }

    /// Render the current frame to a Unicode box-drawn TUI string, highlighting
    /// the currently focused control with `[> Label <]`.
    pub fn render(&self) -> Result<String> {
        let focused = self.focused_key();
        let body_lines = render_node(&self.frame["root"], focused);
        let title = format!("Loop TUI (rev {})", self.revision);
        Ok(draw_box(Some(&title), &body_lines))
    }

    /// Handle a keyboard input (`"Tab"`, `"BackTab"`, `"Enter"`, `"Space"`).
    ///
    /// Navigation keys update focus and return `None`. Activation/change keys
    /// emit a semantic UI event JSON object conforming to `contracts/ui/wit/surfaces.wit`
    /// and `loop_core::surface::SurfaceState::submit_event`.
    pub fn dispatch_key(&mut self, key: &str) -> Option<Value> {
        match key {
            "Tab" => {
                if !self.focusable_keys.is_empty() {
                    self.focused_index = (self.focused_index + 1) % self.focusable_keys.len();
                }
                None
            }
            "BackTab" | "Shift+Tab" => {
                if !self.focusable_keys.is_empty() {
                    self.focused_index = (self.focused_index + self.focusable_keys.len() - 1)
                        % self.focusable_keys.len();
                }
                None
            }
            "Enter" | "Space" | " " => {
                let target_key = self.focused_key()?.to_owned();
                let ctrl = self.controls.get(&target_key)?.clone();
                let kind = ctrl["type"].as_str()?;
                match kind {
                    "button" => {
                        self.sequence += 1;
                        Some(json!({
                            "revision": self.revision,
                            "sequence": self.sequence,
                            "key": target_key,
                            "type": "activate"
                        }))
                    }
                    "toggle" => {
                        let current = ctrl["value"].as_bool().unwrap_or(false);
                        self.sequence += 1;
                        Some(json!({
                            "revision": self.revision,
                            "sequence": self.sequence,
                            "key": target_key,
                            "type": "change",
                            "value": !current
                        }))
                    }
                    "select" => {
                        let options = ctrl["options"].as_array()?;
                        if options.is_empty() {
                            return None;
                        }
                        let current = ctrl["value"].as_str();
                        let next_idx = current
                            .and_then(|cur| {
                                options
                                    .iter()
                                    .position(|opt| opt["value"].as_str() == Some(cur))
                            })
                            .map(|idx| (idx + 1) % options.len())
                            .unwrap_or(0);
                        let next_val = options[next_idx]["value"].as_str()?;
                        self.sequence += 1;
                        Some(json!({
                            "revision": self.revision,
                            "sequence": self.sequence,
                            "key": target_key,
                            "type": "change",
                            "value": next_val
                        }))
                    }
                    "input" if key == "Enter" => {
                        let val = ctrl["value"].as_str().unwrap_or("");
                        self.sequence += 1;
                        Some(json!({
                            "revision": self.revision,
                            "sequence": self.sequence,
                            "key": target_key,
                            "type": "change",
                            "value": val
                        }))
                    }
                    _ => None,
                }
            }
            _ => None,
        }
    }
}

fn collect_focusable_keys(node: &Value, controls: &BTreeMap<String, Value>, out: &mut Vec<String>) {
    if let Some(key) = node["key"].as_str()
        && controls.contains_key(key)
    {
        out.push(key.to_owned());
    }
    if let Some(children) = node["children"].as_array() {
        for child in children {
            collect_focusable_keys(child, controls, out);
        }
    }
}

fn render_node(node: &Value, focused_key: Option<&str>) -> Vec<String> {
    let key = node["key"].as_str().unwrap_or("");
    let kind = node["type"].as_str().unwrap_or("text");
    let is_focused = focused_key.is_some_and(|fk| fk == key);
    let disabled = node["disabled"].as_bool().unwrap_or(false);
    let loading = node["loading"].as_bool().unwrap_or(false);

    match kind {
        "column" => {
            let mut lines = Vec::new();
            if let Some(children) = node["children"].as_array() {
                for child in children {
                    lines.extend(render_node(child, focused_key));
                }
            }
            if lines.is_empty() {
                lines.push(String::new());
            }
            lines
        }
        "row" => {
            let children = match node["children"].as_array() {
                Some(c) if !c.is_empty() => c,
                _ => return vec![String::new()],
            };
            let blocks: Vec<Vec<String>> = children
                .iter()
                .map(|c| render_node(c, focused_key))
                .collect();
            let max_height = blocks.iter().map(Vec::len).max().unwrap_or(1);
            let widths: Vec<usize> = blocks
                .iter()
                .map(|b| b.iter().map(|l| l.chars().count()).max().unwrap_or(0))
                .collect();
            let mut out = Vec::with_capacity(max_height);
            for row_idx in 0..max_height {
                let mut parts = Vec::with_capacity(blocks.len());
                for (col_idx, block) in blocks.iter().enumerate() {
                    let line = block.get(row_idx).map(String::as_str).unwrap_or("");
                    let pad = widths[col_idx].saturating_sub(line.chars().count());
                    parts.push(format!("{line}{}", " ".repeat(pad)));
                }
                out.push(parts.join("  ").trim_end().to_owned());
            }
            out
        }
        "panel" => {
            let title = node["label"]
                .as_str()
                .or_else(|| node["text"].as_str())
                .filter(|s| !s.is_empty());
            let mut inner = Vec::new();
            if let Some(children) = node["children"].as_array() {
                for child in children {
                    inner.extend(render_node(child, focused_key));
                }
            }
            if inner.is_empty() {
                inner.push(String::new());
            }
            draw_box(title, &inner).lines().map(str::to_owned).collect()
        }
        "text" => {
            let content = node["text"]
                .as_str()
                .or_else(|| node["label"].as_str())
                .unwrap_or("");
            let formatted = match node["tone"].as_str() {
                Some("danger") => format!("! {content}"),
                Some("accent") => format!("* {content}"),
                Some("muted") => format!("· {content}"),
                _ => content.to_owned(),
            };
            formatted.lines().map(str::to_owned).collect()
        }
        "badge" => {
            let content = node["text"]
                .as_str()
                .or_else(|| node["label"].as_str())
                .unwrap_or("");
            vec![format!("[{content}]")]
        }
        "live-readout" => {
            let label = node["label"].as_str().unwrap_or("Readout");
            let val = node["text"]
                .as_str()
                .or_else(|| node["value"].as_str())
                .unwrap_or("");
            vec![format!("{label}: {val}")]
        }
        "button" => {
            let label = node["label"]
                .as_str()
                .or_else(|| node["text"].as_str())
                .unwrap_or("Button");
            let suffix = state_suffix(disabled, loading);
            if is_focused && !disabled && !loading {
                vec![format!("[> {label}{suffix} <]")]
            } else {
                vec![format!("[ {label}{suffix} ]")]
            }
        }
        "input" => {
            let label = node["label"].as_str().unwrap_or("Input");
            let value = node["value"].as_str().unwrap_or("");
            let suffix = state_suffix(disabled, loading);
            if is_focused && !disabled && !loading {
                vec![format!("[> {label}: {value}_{suffix} <]")]
            } else {
                vec![format!("[ {label}: {value}{suffix} ]")]
            }
        }
        "toggle" => {
            let label = node["label"].as_str().unwrap_or("Toggle");
            let checked = node["value"].as_bool().unwrap_or(false);
            let box_mark = if checked { "[x]" } else { "[ ]" };
            let suffix = state_suffix(disabled, loading);
            if is_focused && !disabled && !loading {
                vec![format!("[> {box_mark} {label}{suffix} <]")]
            } else {
                vec![format!("[ {box_mark} {label}{suffix} ]")]
            }
        }
        "select" => {
            let label = node["label"].as_str().unwrap_or("Select");
            let current_val = node["value"].as_str();
            let display = current_val
                .and_then(|val| {
                    node["options"].as_array().and_then(|opts| {
                        opts.iter()
                            .find(|o| o["value"].as_str() == Some(val))
                            .and_then(|o| o["label"].as_str())
                    })
                })
                .or(current_val)
                .unwrap_or("(none)");
            let suffix = state_suffix(disabled, loading);
            if is_focused && !disabled && !loading {
                vec![format!("[> {label}: <{display}>{suffix} <]")]
            } else {
                vec![format!("[ {label}: <{display}>{suffix} ]")]
            }
        }
        other => vec![format!("<{other}:{key}>")],
    }
}

fn state_suffix(disabled: bool, loading: bool) -> &'static str {
    if loading {
        " (loading...)"
    } else if disabled {
        " (disabled)"
    } else {
        ""
    }
}

fn draw_box(title: Option<&str>, lines: &[String]) -> String {
    let title_width = title.map(|t| t.chars().count() + 2).unwrap_or(0);
    let content_width = lines
        .iter()
        .map(|l| l.chars().count())
        .max()
        .unwrap_or(0)
        .max(title_width);

    let mut out = String::new();
    // Top border: ┌─ Title ─┐ or ┌───┐
    if let Some(t) = title {
        let header = format!(" {t} ");
        let remaining = content_width + 2 - header.chars().count();
        out.push('┌');
        out.push('─');
        out.push_str(&header);
        out.push_str(&"─".repeat(remaining.saturating_sub(1)));
        out.push_str("┐\n");
    } else {
        out.push('┌');
        out.push_str(&"─".repeat(content_width + 2));
        out.push_str("┐\n");
    }

    for line in lines {
        let pad = content_width.saturating_sub(line.chars().count());
        out.push_str("│ ");
        out.push_str(line);
        out.push_str(&" ".repeat(pad));
        out.push_str(" │\n");
    }

    out.push('└');
    out.push_str(&"─".repeat(content_width + 2));
    out.push('┘');
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use loop_core::surface::SurfaceState;

    const COUNTER_SURFACE_FIXTURE: &str = r#"{
        "revision": 0,
        "root": {
            "key": "counter_root",
            "type": "column",
            "children": [
                {
                    "key": "heading",
                    "type": "text",
                    "text": "Counter: 0",
                    "tone": "accent"
                },
                {
                    "key": "actions",
                    "type": "row",
                    "children": [
                        {
                            "key": "inc",
                            "type": "button",
                            "label": "Increment",
                            "text": "+"
                        },
                        {
                            "key": "reset",
                            "type": "button",
                            "label": "Reset",
                            "tone": "danger"
                        }
                    ]
                }
            ]
        }
    }"#;

    #[test]
    fn renders_shared_counter_fixture_with_unicode_borders_and_focus() {
        let rendered = render_frame_to_tui(COUNTER_SURFACE_FIXTURE).unwrap();
        assert!(rendered.contains("┌─ Loop TUI (rev 0) ─"));
        assert!(rendered.contains("┐"));
        assert!(rendered.contains("* Counter: 0"));
        assert!(rendered.contains("[> Increment <]"));
        assert!(rendered.contains("[ Reset ]"));
        assert!(rendered.contains("└"));
    }

    #[test]
    fn tab_and_enter_dispatch_valid_semantic_ui_event() {
        let mut surface = SurfaceState::new();
        surface.commit_frame(COUNTER_SURFACE_FIXTURE).unwrap();

        let mut session = TuiSession::new(COUNTER_SURFACE_FIXTURE).unwrap();
        assert_eq!(session.focused_key(), Some("inc"));

        // Enter on focused "inc" button dispatches activate event
        let ev1 = session
            .dispatch_key("Enter")
            .expect("expected activate event");
        assert_eq!(ev1["type"], "activate");
        assert_eq!(ev1["key"], "inc");
        assert_eq!(ev1["revision"], 0);
        assert_eq!(ev1["sequence"], 1);
        surface.submit_event(&ev1.to_string()).unwrap();

        // Tab moves focus to "reset"
        assert!(session.dispatch_key("Tab").is_none());
        assert_eq!(session.focused_key(), Some("reset"));
        let rendered_after_tab = session.render().unwrap();
        assert!(rendered_after_tab.contains("[ Increment ]"));
        assert!(rendered_after_tab.contains("[> Reset <]"));

        // Space activates "reset"
        let ev2 = session
            .dispatch_key("Space")
            .expect("expected activate event");
        assert_eq!(ev2["type"], "activate");
        assert_eq!(ev2["key"], "reset");
        assert_eq!(ev2["sequence"], 2);
        surface.submit_event(&ev2.to_string()).unwrap();
    }

    #[test]
    fn toggle_and_select_emit_valid_change_events() {
        let fixture = r#"{
            "revision": 0,
            "root": {
                "key": "form",
                "type": "column",
                "children": [
                    {
                        "key": "notify",
                        "type": "toggle",
                        "label": "Notifications",
                        "value": false
                    },
                    {
                        "key": "theme",
                        "type": "select",
                        "label": "Theme",
                        "value": "light",
                        "options": [
                            { "value": "light", "label": "Light" },
                            { "value": "dark", "label": "Dark" }
                        ]
                    }
                ]
            }
        }"#;
        let mut surface = SurfaceState::new();
        surface.commit_frame(fixture).unwrap();

        let mut session = TuiSession::new(fixture).unwrap();
        let rendered = session.render().unwrap();
        assert!(rendered.contains("[> [ ] Notifications <]"));
        assert!(rendered.contains("[ Theme: <Light> ]"));

        let ev1 = session.dispatch_key("Space").unwrap();
        assert_eq!(ev1["type"], "change");
        assert_eq!(ev1["key"], "notify");
        assert_eq!(ev1["value"], true);
        surface.submit_event(&ev1.to_string()).unwrap();

        session.dispatch_key("Tab");
        let ev2 = session.dispatch_key("Enter").unwrap();
        assert_eq!(ev2["type"], "change");
        assert_eq!(ev2["key"], "theme");
        assert_eq!(ev2["value"], "dark");
        surface.submit_event(&ev2.to_string()).unwrap();
    }

    #[test]
    fn rejects_invalid_frame_via_loop_core_validator() {
        let bad = r#"{"revision":0,"root":{"key":"btn","type":"button"}}"#;
        assert!(render_frame_to_tui(bad).is_err());
    }
}
