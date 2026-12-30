use crate::runtime::{
    Input,
    pointer::{Capture, Snapshot},
};
use anyhow::{Result, ensure};
use std::{collections::BTreeSet, mem, time::Instant};
use winit::{
    dpi::{PhysicalPosition, PhysicalSize},
    event::{ElementState, MouseButton, MouseScrollDelta, WindowEvent},
    keyboard::{KeyCode, PhysicalKey},
    window::{CursorGrabMode, Window},
};

// Keep the OS effects on the event-loop thread and out of the guest hostcalls.
trait Cursor {
    fn focused(&self) -> bool;
    fn grab(&self, mode: CursorGrabMode) -> bool;
    fn visible(&self, visible: bool);
}

impl Cursor for Window {
    fn focused(&self) -> bool {
        self.has_focus()
    }

    fn grab(&self, mode: CursorGrabMode) -> bool {
        self.set_cursor_grab(mode).is_ok()
    }

    fn visible(&self, visible: bool) {
        self.set_cursor_visible(visible);
    }
}

#[derive(Default)]
struct Changes {
    motion: (f64, f64),
    lines: (f64, f64),
    pixels: (f64, f64),
    pressed: u32,
    released: u32,
}

#[derive(Default)]
pub(super) struct Controls {
    gamepads: Option<super::gamepads::Gamepads>,
    pads: crate::runtime::pads::Queue,
    held: BTreeSet<String>,
    // Preserve taps entirely between two successfully acquired frames.
    pressed: BTreeSet<String>,
    cursor: Option<PhysicalPosition<f64>>,
    first_event: Option<Instant>,
    pub events: u64,
    enabled: bool,
    focused: bool,
    focus_changed: bool,
    captured: bool,
    denied: bool,
    activation: bool,
    buttons: u32,
    changes: Changes,
}

impl Controls {
    fn disconnect(&mut self) {
        self.gamepads = None;
        self.pads.reset();
    }

    pub(super) fn controllers(
        &mut self,
        approved: bool,
        window: &Window,
    ) -> Option<crate::runtime::controllers::Snapshot> {
        if !approved || !self.focused || !window.has_focus() {
            if self.gamepads.is_some() {
                self.disconnect();
            }
            return None;
        }
        if self.gamepads.is_none() {
            self.gamepads = super::gamepads::Gamepads::new().ok();
        }
        if self.gamepads.as_mut()?.poll(&mut self.pads).is_err() {
            self.disconnect();
            return None;
        }
        Some(self.pads.sample())
    }

    pub fn set_enabled(&mut self, enabled: bool) {
        self.enabled = enabled;
    }

    pub fn event(&mut self, event: &WindowEvent, window: &Window) -> Result<()> {
        self.handle(event, window)
    }

    fn handle(&mut self, event: &WindowEvent, window: &impl Cursor) -> Result<()> {
        match event {
            WindowEvent::Focused(focused) => {
                self.focus_changed |= self.focused != *focused;
                self.focused = *focused;
                if !focused {
                    self.disconnect();
                    self.cursor = None;
                    self.release(window)?;
                }
                return Ok(());
            }
            _ if self.enabled && !self.focused => return Ok(()),
            WindowEvent::KeyboardInput {
                event,
                is_synthetic: false,
                ..
            } if !event.repeat => {
                let PhysicalKey::Code(code) = event.physical_key else {
                    return Ok(());
                };
                self.key(code, event.state, window)?;
            }
            WindowEvent::MouseInput { state, button, .. } => {
                let (mask, name) = match button {
                    MouseButton::Left => (1, "MouseLeft"),
                    MouseButton::Right => (2, "MouseRight"),
                    MouseButton::Middle => (4, "MouseMiddle"),
                    MouseButton::Back if self.enabled => (8, "MouseBack"),
                    MouseButton::Forward if self.enabled => (16, "MouseForward"),
                    _ => return Ok(()),
                };
                if state.is_pressed() {
                    self.changes.pressed |= mask & !self.buttons;
                    self.buttons |= mask;
                } else {
                    // A release left over from a capture transition has no paired press.
                    self.changes.released |= mask & self.buttons;
                    self.buttons &= !mask;
                }
                if !self.enabled || self.captured {
                    self.button(name.into(), *state);
                }
            }
            WindowEvent::MouseWheel { delta, .. } if self.enabled => match delta {
                MouseScrollDelta::LineDelta(x, y) => {
                    accumulate(&mut self.changes.lines, (f64::from(*x), f64::from(*y)));
                }
                MouseScrollDelta::PixelDelta(p) => {
                    accumulate(&mut self.changes.pixels, (p.x, p.y));
                }
            },
            WindowEvent::CursorMoved { position, .. } => self.cursor = Some(*position),
            WindowEvent::CursorLeft { .. } => self.cursor = None,
            _ => return Ok(()),
        }
        self.record();
        Ok(())
    }

    fn key(&mut self, code: KeyCode, state: ElementState, window: &impl Cursor) -> Result<()> {
        if self.enabled && code == KeyCode::Escape && state.is_pressed() {
            self.release(window)?;
        }
        self.button(format!("{code:?}"), state);
        Ok(())
    }

    pub fn motion(&mut self, delta: (f64, f64)) {
        if self.captured && self.focused {
            accumulate(&mut self.changes.motion, delta);
            self.record();
        }
    }

    fn record(&mut self) {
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

    pub fn snapshot(&mut self, approved: bool) -> Snapshot {
        let changes = mem::take(&mut self.changes);
        self.activation = self.enabled
            && approved
            && self.focused
            && !self.captured
            && changes.pressed != 0
            && !self.held.contains("Escape");
        Snapshot {
            focused: self.focused,
            focus_changed: mem::take(&mut self.focus_changed),
            capture: if !approved || self.denied {
                Capture::Denied
            } else if self.captured {
                Capture::Granted
            } else {
                Capture::Free
            },
            activation: self.activation,
            motion: changes.motion,
            wheel_lines: changes.lines,
            wheel_pixels: changes.pixels,
            pressed: changes.pressed,
            released: changes.released,
            held: self.buttons,
        }
    }

    pub fn apply(&mut self, window: &Window, request: Option<bool>) -> Result<()> {
        self.commit(window, request)
    }

    fn commit(&mut self, window: &impl Cursor, request: Option<bool>) -> Result<()> {
        let activation = mem::take(&mut self.activation);
        match request {
            Some(false) if self.captured => self.release(window)?,
            Some(true) if !self.captured => {
                self.clear();
                self.captured = activation
                    && self.focused
                    && window.focused()
                    && (window.grab(CursorGrabMode::Locked)
                        || window.grab(CursorGrabMode::Confined));
                self.denied = !self.captured;
                if self.captured {
                    window.visible(false);
                }
            }
            _ => {}
        }
        Ok(())
    }

    pub fn reset(&mut self, window: &Window) -> Result<()> {
        self.disconnect();
        self.release(window)
    }

    pub(super) fn release_pointer(&mut self, window: &Window) -> Result<()> {
        self.release(window)
    }

    fn release(&mut self, window: &impl Cursor) -> Result<()> {
        self.clear();
        self.denied = false;
        if self.captured {
            let released = window.grab(CursorGrabMode::None);
            window.visible(true);
            // Keep ownership on failure so shutdown can retry before dropping the window.
            ensure!(released, "failed to release pointer capture");
            self.captured = false;
        }
        Ok(())
    }

    fn clear(&mut self) {
        self.held.clear();
        self.pressed.clear();
        self.buttons = 0;
        self.changes = Changes::default();
        self.first_event = None;
        self.activation = false;
    }
}

fn accumulate(value: &mut (f64, f64), delta: (f64, f64)) {
    let next = (value.0 + delta.0, value.1 + delta.1);
    if next.0.is_finite() && next.1.is_finite() {
        *value = next;
    }
}

#[cfg(test)]
mod tests;
