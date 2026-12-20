//! Keyed semantic Loop UI HUD driven by the sandboxed Rust game Component.
use anyhow::{Context, Result};
use egui::{Button, Checkbox, Context as UiContext, Id, Response, Ui};
use loop_core::surface::SurfaceState;
use serde_json::{Value, json};

use super::GameCommand;

pub(crate) struct Hud {
    surface: SurfaceState,
    root: Value,
    sequence: u64,
    pending: Vec<(String, GameCommand, Option<bool>)>,
}

impl Default for Hud {
    fn default() -> Self {
        Self {
            surface: SurfaceState::new(),
            root: Value::Null,
            sequence: 0,
            pending: Vec::new(),
        }
    }
}

impl Hud {
    pub(crate) fn update_from_component_json(&mut self, root_json: &str) -> Result<()> {
        let root: Value = serde_json::from_str(root_json)
            .context("parse semantic HUD tree emitted by game component")?;
        let revision = self.surface.revision().map_or(0, |prev| prev + 1);
        self.surface
            .commit_frame(&json!({ "revision": revision, "root": root }).to_string())
            .context("validate semantic Loop UI frame")?;
        self.root = root;
        Ok(())
    }

    pub(crate) fn show(&mut self, ctx: &UiContext, authored: bool) {
        let Some(children) = self.root["children"].as_array() else {
            return;
        };
        let mut actions = Vec::new();
        egui::Window::new("Loop Semantic HUD")
            .id(Id::unique("loop-game-semantic-hud"))
            .title_bar(!authored)
            // Restored and replayed scenes must not depend on elapsed wall time.
            .fade_in(!authored)
            .default_pos(egui::pos2(16., 16.))
            .resizable(false)
            .collapsible(false)
            .show(ctx, |ui| {
                for node in children {
                    if let Some((_, Some(action))) = widget(ui, node) {
                        actions.push(action);
                    }
                }
            });
        for action in actions {
            if !self.pending.iter().any(|(k, _, _)| k == &action.0) {
                self.pending.push(action);
            }
        }
    }

    pub(crate) fn drain(&mut self) -> Result<Vec<GameCommand>> {
        let revision = self.surface.revision().context("uninitialized HUD")?;
        let pending = std::mem::take(&mut self.pending);
        let mut commands = Vec::with_capacity(pending.len());
        for (key, cmd, toggle_val) in pending {
            self.submit(revision, &key, toggle_val)?;
            self.surface.pop_event().context("HUD event not queued")?;
            commands.push(cmd);
        }
        Ok(commands)
    }

    fn submit(&mut self, revision: u64, key: &str, toggle_val: Option<bool>) -> Result<()> {
        self.sequence += 1;
        let mut event = json!({
            "revision": revision,
            "sequence": self.sequence,
            "key": key,
        });
        if let Some(value) = toggle_val {
            event["type"] = "change".into();
            event["value"] = value.into();
        } else {
            event["type"] = "activate".into();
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

type HudAction = (String, GameCommand, Option<bool>);

fn widget(ui: &mut Ui, node: &Value) -> Option<(Response, Option<HudAction>)> {
    let key = node["key"].as_str()?;
    let label = node["label"].as_str().unwrap_or_default();
    let enabled = node["disabled"] != true;
    ui.push_id(key, |ui| match node["type"].as_str()? {
        "text" => Some((ui.label(node["text"].as_str().unwrap_or_default()), None)),
        "button" => {
            let response = ui.add_enabled(enabled, Button::new(label));
            let action = response.clicked().then(|| {
                let cmd = match key {
                    "mode" => GameCommand::TogglePaused,
                    "speed-up" => GameCommand::AdjustSpeed(5),
                    "speed-down" => GameCommand::AdjustSpeed(-5),
                    "marker-right" => GameCommand::NudgeMarker(50),
                    "marker-left" => GameCommand::NudgeMarker(-50),
                    _ => GameCommand::TogglePaused,
                };
                (key.to_string(), cmd, None)
            });
            Some((response, action))
        }
        "toggle" => {
            let mut value = node["value"].as_bool().unwrap_or_default();
            let response = ui.add_enabled(enabled, Checkbox::new(&mut value, label));
            let action = response
                .changed()
                .then(|| (key.to_string(), GameCommand::ToggleDetails, Some(value)));
            Some((response, action))
        }
        _ => None,
    })
    .inner
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_tree(tick: u64, interactive: bool) -> String {
        json!({
            "type": "column",
            "key": "hud",
            "children": [
                { "type": "text", "key": "phase", "text": format!("Tick {tick}") },
                { "type": "button", "key": "mode", "label": "Pause", "disabled": !interactive },
                { "type": "button", "key": "marker-right", "label": "Marker +0.05", "disabled": !interactive },
                { "type": "toggle", "key": "details", "label": "Show telemetry", "value": true, "disabled": !interactive }
            ]
        })
        .to_string()
    }

    #[test]
    fn disabled_and_stale_events_are_rejected() -> Result<()> {
        let mut hud = Hud::default();
        hud.update_from_component_json(&sample_tree(0, true))?;
        hud.update_from_component_json(&sample_tree(1, true))?;
        assert!(hud.submit(0, "mode", None).is_err());
        hud.submit(1, "mode", None)?;
        assert!(hud.surface.pop_event().is_some());
        hud.update_from_component_json(&sample_tree(2, false))?;
        assert!(hud.submit(2, "mode", None).is_err());
        hud.surface.close();
        assert!(hud.submit(2, "details", Some(false)).is_err());
        Ok(())
    }

    #[test]
    fn section_click_drains_one_command_after_release() -> Result<()> {
        let mut hud = Hud::default();
        let ctx = UiContext::default();
        let mut center = egui::Pos2::ZERO;
        let draw = |hud: &mut Hud, tick, events| -> Result<egui::Pos2> {
            hud.update_from_component_json(&sample_tree(tick, true))?;
            let mut point = egui::Pos2::ZERO;
            let mut output = ctx.run_ui(
                egui::RawInput {
                    events,
                    ..Default::default()
                },
                |ui| {
                    let node = &hud.root["children"][2];
                    let (response, action) = widget(ui, node).unwrap();
                    point = response.rect.center();
                    if let Some(cmd) = action {
                        hud.pending.push(cmd);
                    }
                },
            );
            output.textures_delta.clear();
            Ok(point)
        };
        for tick in 0..2 {
            center = draw(&mut hud, tick, vec![])?;
        }
        let press = |pressed| egui::Event::PointerButton {
            pos: center,
            button: egui::PointerButton::Primary,
            pressed,
            modifiers: Default::default(),
        };
        draw(
            &mut hud,
            2,
            vec![egui::Event::PointerMoved(center), press(true)],
        )?;
        assert!(hud.drain()?.is_empty());
        draw(&mut hud, 3, vec![press(false)])?;
        assert!(matches!(
            hud.drain()?.as_slice(),
            [GameCommand::NudgeMarker(50)]
        ));
        assert!(hud.drain()?.is_empty());
        Ok(())
    }

    #[test]
    fn readout_frames_keep_control_identity_and_keyboard_focus() -> Result<()> {
        let mut hud = Hud::default();
        let ctx = UiContext::default();
        let mut mode_id = None;
        for tick in 0..8 {
            hud.update_from_component_json(&sample_tree(tick, true))?;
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
                widget(ui, &nodes[3]).unwrap();
            });
            output.textures_delta.clear();
        }
        Ok(())
    }
}
