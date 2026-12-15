use std::collections::HashSet;

use winit::keyboard::KeyCode;

#[derive(Default)]
pub(crate) struct Input {
    focused: bool,
    captured: bool,
    held: HashSet<KeyCode>,
    delta: (f64, f64),
    pressed: u32,
}

impl Input {
    pub(crate) fn focus(&mut self, focused: bool) {
        self.focused = focused;
        if !focused {
            self.set_capture(false);
        }
    }

    pub(crate) fn is_focused(&self) -> bool {
        self.focused
    }

    pub(crate) fn set_capture(&mut self, captured: bool) {
        let was_captured = self.captured;
        self.captured = captured && self.focused;
        if !self.captured || !was_captured {
            self.held.clear();
            self.pressed = 0;
            self.delta = (0.0, 0.0);
        }
    }

    pub(crate) fn is_captured(&self) -> bool {
        self.captured
    }

    pub(crate) fn key(&mut self, key: KeyCode, pressed: bool) {
        if self.focused {
            if pressed {
                let was_held = self.held_mask();
                if self.held.insert(key) && self.captured {
                    self.pressed |= key_mask(key) & !was_held;
                }
            } else {
                self.held.remove(&key);
            }
        }
    }

    pub(crate) fn raw_motion(&mut self, dx: f64, dy: f64) {
        if self.focused && self.captured && dx.is_finite() && dy.is_finite() {
            self.delta.0 += dx;
            self.delta.1 += dy;
        }
    }

    pub(crate) fn take_delta(&mut self) -> (f64, f64) {
        std::mem::take(&mut self.delta)
    }

    pub(crate) fn held(&self, key: KeyCode) -> bool {
        self.held.contains(&key)
    }

    fn held_mask(&self) -> u32 {
        self.held.iter().fold(0, |mask, key| mask | key_mask(*key))
    }

    /// Drain edges and relative motion once per authored simulation step.
    pub(crate) fn take_authored(&mut self) -> (u32, u32, f32, f32) {
        let (dx, dy) = self.take_delta();
        let pressed = std::mem::take(&mut self.pressed);
        if !self.captured {
            return (0, 0, 0.0, 0.0);
        }
        (
            self.held_mask(),
            pressed,
            dx.clamp(-4096.0, 4096.0) as f32,
            dy.clamp(-4096.0, 4096.0) as f32,
        )
    }
}

fn key_mask(key: KeyCode) -> u32 {
    let bit = match key {
        KeyCode::KeyW => 0,
        KeyCode::KeyA => 1,
        KeyCode::KeyS => 2,
        KeyCode::KeyD => 3,
        KeyCode::Space => 4,
        KeyCode::ShiftLeft | KeyCode::ShiftRight => 5,
        KeyCode::KeyE => 6,
        KeyCode::KeyR => 7,
        KeyCode::ArrowLeft => 8,
        KeyCode::ArrowRight => 9,
        KeyCode::ArrowUp => 10,
        KeyCode::ArrowDown => 11,
        _ => return 0,
    };
    1 << bit
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn focus_and_capture_gate_input() {
        let mut input = Input::default();
        assert!(!input.is_focused());
        input.set_capture(true);
        input.key(KeyCode::KeyW, true);
        input.raw_motion(1.0, 2.0);
        assert!(!input.is_captured());
        assert!(!input.held(KeyCode::KeyW));
        assert_eq!(input.take_delta(), (0.0, 0.0));

        input.focus(true);
        assert!(input.is_focused());
        input.key(KeyCode::KeyW, true);
        input.raw_motion(1.0, 2.0);
        assert!(input.held(KeyCode::KeyW));
        assert_eq!(input.take_delta(), (0.0, 0.0));

        input.set_capture(true);
        assert!(input.is_captured());
        input.raw_motion(1.0, 2.0);
        input.raw_motion(3.0, -1.0);
        input.raw_motion(f64::NAN, 2.0);
        input.raw_motion(1.0, f64::INFINITY);
        assert_eq!(input.take_delta(), (4.0, 1.0));
        assert_eq!(input.take_delta(), (0.0, 0.0));

        input.raw_motion(5.0, 6.0);
        input.set_capture(false);
        assert!(!input.is_captured());
        assert_eq!(input.take_delta(), (0.0, 0.0));
    }

    #[test]
    fn authored_edges_survive_release_and_ignore_repeat() {
        let mut input = Input::default();
        input.focus(true);
        input.set_capture(true);
        input.key(KeyCode::KeyE, true);
        input.key(KeyCode::KeyE, true);
        input.key(KeyCode::KeyE, false);
        input.key(KeyCode::KeyW, true);
        assert_eq!(input.take_authored(), (1, 1 | (1 << 6), 0.0, 0.0));
        assert_eq!(input.take_authored(), (1, 0, 0.0, 0.0));
    }

    #[test]
    fn authored_masks_share_shift_and_cover_all_controls() {
        let mut input = Input::default();
        input.focus(true);
        input.set_capture(true);
        for key in [
            KeyCode::KeyW,
            KeyCode::KeyA,
            KeyCode::KeyS,
            KeyCode::KeyD,
            KeyCode::Space,
            KeyCode::ShiftLeft,
            KeyCode::KeyE,
            KeyCode::KeyR,
            KeyCode::ArrowLeft,
            KeyCode::ArrowRight,
            KeyCode::ArrowUp,
            KeyCode::ArrowDown,
        ] {
            input.key(key, true);
        }
        assert_eq!(input.take_authored(), (0xfff, 0xfff, 0.0, 0.0));
        input.key(KeyCode::ShiftRight, true);
        input.key(KeyCode::ShiftLeft, false);
        assert_eq!(input.take_authored(), (0xfff, 0, 0.0, 0.0));
    }

    #[test]
    fn authored_motion_is_bounded_and_release_clears_everything() {
        let mut input = Input::default();
        input.focus(true);
        input.key(KeyCode::KeyW, true);
        assert_eq!(input.take_authored(), (0, 0, 0.0, 0.0));
        input.set_capture(true);
        input.key(KeyCode::KeyA, true);
        input.raw_motion(9000.0, -8000.0);
        assert_eq!(input.take_authored(), (2, 2, 4096.0, -4096.0));
        input.key(KeyCode::KeyE, true);
        input.raw_motion(8.0, 9.0);
        input.set_capture(false);
        assert_eq!(input.take_authored(), (0, 0, 0.0, 0.0));
        input.set_capture(true);
        assert_eq!(input.take_authored(), (0, 0, 0.0, 0.0));
        input.key(KeyCode::KeyR, true);
        input.focus(false);
        assert_eq!(input.take_authored(), (0, 0, 0.0, 0.0));
    }

    #[test]
    fn focus_loss_resets_input() {
        let mut input = Input::default();
        input.focus(true);
        input.set_capture(true);
        input.key(KeyCode::KeyA, true);
        input.raw_motion(3.0, 4.0);
        input.focus(false);
        assert!(!input.is_focused());
        assert!(!input.is_captured());
        assert!(!input.held(KeyCode::KeyA));
        assert_eq!(input.take_delta(), (0.0, 0.0));
    }
}
