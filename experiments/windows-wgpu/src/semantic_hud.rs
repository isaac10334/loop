//! A two-control semantic HUD fixture, not a general guest renderer.
use anyhow::{Context, Result};
use egui::{Button, Checkbox, Context as UiContext, Id, Response, Ui};
use loop_core::surface::SurfaceState;
use serde_json::{Value, json};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Action {
    ToggleMode,
    ShowDetails(bool),
}

pub(crate) struct Hud {
    surface: SurfaceState,
    root: Value,
    sequence: u64,
    pending: Vec<Action>,
    pub(crate) details: bool,
}

impl Default for Hud {
    fn default() -> Self {
        Self {
            surface: SurfaceState::new(),
            root: Value::Null,
            sequence: 0,
            pending: Vec::new(),
            details: true,
        }
    }
}

impl Hud {
    pub(crate) fn update(&mut self, phase: f32, paused: bool, interactive: bool) -> Result<()> {
        let revision = self.surface.revision().map_or(0, |prev| prev + 1);
        let readout = if self.details {
            format!("Phase {phase:.3}")
        } else {
            "Live viewport".into()
        };
        let mode = if paused { "Resume" } else { "Pause" };
        let root = json!({"type":"column","key":"hud","children":[
            {"type":"text","key":"phase","text":readout},
            {"type":"button","key":"mode","label":mode,"disabled":!interactive},
            {"type":"toggle","key":"details","label":"Show phase","value":self.details,"disabled":!interactive}
        ]});
        self.surface
            .commit_frame(&json!({"revision":revision,"root":root}).to_string())?;
        self.root = root;
        Ok(())
    }

    pub(crate) fn show(&mut self, ctx: &UiContext) {
        let labels = self.root["children"]
            .as_array()
            .expect("local HUD frame initialized");
        let mut actions = Vec::new();
        egui::Window::new("Viewport settings")
            .id(Id::unique("loop-viewport-hud"))
            .default_pos(egui::pos2(12., 12.))
            .resizable(false)
            .collapsible(false)
            .show(ctx, |ui| {
                for node in labels {
                    if let Some((_, Some(action))) = widget(ui, node) {
                        actions.push(action);
                    }
                }
            });
        for action in actions {
            if !self.pending.contains(&action) {
                self.pending.push(action);
            }
        }
    }

    pub(crate) fn drain(&mut self) -> Result<Vec<Action>> {
        let revision = self.surface.revision().context("uninitialized HUD")?;
        let pending = std::mem::take(&mut self.pending);
        for action in &pending {
            self.submit(revision, *action)?;
            // The trusted fixture drains checked actions before publishing another frame.
            self.surface.pop_event().context("HUD event not queued")?;
        }
        Ok(pending)
    }

    fn submit(&mut self, revision: u64, action: Action) -> Result<()> {
        self.sequence += 1;
        let mut event = json!({"revision":revision,"sequence":self.sequence});
        match action {
            Action::ToggleMode => {
                event["key"] = "mode".into();
                event["type"] = "activate".into();
            }
            Action::ShowDetails(value) => {
                event["key"] = "details".into();
                event["type"] = "change".into();
                event["value"] = value.into();
            }
        }
        self.surface.submit_event(&event.to_string())?;
        Ok(())
    }
}

impl Drop for Hud {
    fn drop(&mut self) {
        self.surface.close();
    }
}

fn widget(ui: &mut Ui, node: &Value) -> Option<(Response, Option<Action>)> {
    let key = node["key"].as_str()?;
    let label = node["label"].as_str().unwrap_or_default();
    let enabled = node["disabled"] != true;
    ui.push_id(key, |ui| match node["type"].as_str()? {
        "text" => Some((ui.label(node["text"].as_str().unwrap_or_default()), None)),
        "button" => {
            let response = ui.add_enabled(enabled, Button::new(label));
            let action = response.clicked().then_some(Action::ToggleMode);
            Some((response, action))
        }
        "toggle" => {
            let mut value = node["value"].as_bool().unwrap_or_default();
            let response = ui.add_enabled(enabled, Checkbox::new(&mut value, label));
            let action = response.changed().then_some(Action::ShowDetails(value));
            Some((response, action))
        }
        _ => None,
    })
    .inner
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_and_stale_events_are_rejected() -> Result<()> {
        let mut hud = Hud::default();
        hud.update(0., false, true)?;
        hud.update(1., false, true)?;
        assert!(hud.submit(0, Action::ToggleMode).is_err());
        hud.submit(1, Action::ToggleMode)?;
        assert!(hud.surface.pop_event().is_some());
        hud.update(2., false, false)?;
        assert!(hud.submit(2, Action::ToggleMode).is_err());
        hud.surface.close();
        assert!(hud.submit(2, Action::ShowDetails(false)).is_err());
        Ok(())
    }

    #[test]
    fn readout_frames_keep_control_identity_and_keyboard_focus() -> Result<()> {
        let mut hud = Hud::default();
        let ctx = UiContext::default();
        let mut mode_id = None;
        for phase in 0..8 {
            hud.update(phase as f32, false, true)?;
            let mut output = ctx.run_ui(egui::RawInput::default(), |ui| {
                let nodes = hud.root["children"].as_array().unwrap();
                widget(ui, &nodes[0]).unwrap();
                let (response, _) = widget(ui, &nodes[1]).unwrap();
                match mode_id {
                    None => {
                        response.request_focus();
                        mode_id = Some(response.id);
                    }
                    Some(id) => {
                        assert_eq!(response.id, id);
                        assert!(response.has_focus());
                    }
                }
                widget(ui, &nodes[2]).unwrap();
            });
            output.textures_delta.clear(); // No GPU renderer in this focus test.
        }
        Ok(())
    }
}
