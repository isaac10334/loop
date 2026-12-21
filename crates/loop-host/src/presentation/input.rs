use crate::runtime::Input;
use std::{collections::BTreeSet, time::Instant};
use winit::{
    dpi::{PhysicalPosition, PhysicalSize},
    event::{ElementState, MouseButton, WindowEvent},
    keyboard::PhysicalKey,
};

#[derive(Default)]
pub(super) struct Controls {
    held: BTreeSet<String>,
    // Preserve taps entirely between two successfully acquired frames.
    pressed: BTreeSet<String>,
    cursor: Option<PhysicalPosition<f64>>,
    first_event: Option<Instant>,
    pub events: u64,
}

impl Controls {
    pub fn event(&mut self, event: &WindowEvent) {
        match event {
            WindowEvent::KeyboardInput {
                event,
                is_synthetic: false,
                ..
            } if !event.repeat => {
                let PhysicalKey::Code(code) = event.physical_key else {
                    return;
                };
                self.button(format!("{code:?}"), event.state);
            }
            WindowEvent::MouseInput { state, button, .. } => {
                let name = match button {
                    MouseButton::Left => "MouseLeft",
                    MouseButton::Middle => "MouseMiddle",
                    MouseButton::Right => "MouseRight",
                    _ => return,
                };
                self.button(name.into(), *state);
            }
            WindowEvent::CursorMoved { position, .. } => self.cursor = Some(*position),
            WindowEvent::CursorLeft { .. } => self.cursor = None,
            WindowEvent::Focused(false) => {
                self.held.clear();
                self.pressed.clear();
                self.cursor = None;
                self.first_event = None;
                return;
            }
            _ => return,
        }
        self.events += 1;
        self.first_event.get_or_insert_with(Instant::now);
    }

    fn button(&mut self, key: String, state: ElementState) {
        if state.is_pressed() {
            self.pressed.insert(key.clone());
            self.held.insert(key);
        } else {
            self.held.remove(&key);
        }
    }

    pub fn sample(&mut self, input: &mut Input, size: PhysicalSize<u32>) -> Option<Instant> {
        input.keys = self.held.union(&self.pressed).cloned().collect();
        self.pressed.clear();
        input.pointer = self.cursor.and_then(|p| {
            let x = p.x / f64::from(size.width);
            let y = p.y / f64::from(size.height);
            ((0.0..1.0).contains(&x) && (0.0..1.0).contains(&y)).then_some((
                x as f32 * input.width as f32,
                y as f32 * input.height as f32,
            ))
        });
        self.first_event.take()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn taps_survive_skips_but_not_focus_loss_and_pointer_scales_to_output() {
        let mut controls = Controls::default();
        let mut input = Input {
            sequence: 0,
            width: 400,
            height: 100,
            keys: vec![],
            pointer: None,
            elapsed_us: 0,
            checkpoint: None,
        };
        controls.cursor = Some(PhysicalPosition::new(40.0, 30.0));
        controls.button("Space".into(), ElementState::Pressed);
        controls.button("Space".into(), ElementState::Released);
        controls.button("ArrowLeft".into(), ElementState::Pressed);
        controls.sample(&mut input, PhysicalSize::new(80, 120));
        assert_eq!(input.pointer, Some((200.0, 25.0)));
        assert_eq!(input.keys, ["ArrowLeft", "Space"]);
        controls.sample(&mut input, PhysicalSize::new(160, 60));
        assert_eq!(input.pointer, Some((100.0, 50.0)));
        assert_eq!(input.keys, ["ArrowLeft"]);
        controls.event(&WindowEvent::Focused(false));
        controls.sample(&mut input, PhysicalSize::new(160, 60));
        assert!(input.keys.is_empty() && input.pointer.is_none());
    }
}
