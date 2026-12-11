use std::collections::HashSet;

use winit::keyboard::KeyCode;

#[derive(Default)]
pub(crate) struct Input {
    focused: bool,
    captured: bool,
    held: HashSet<KeyCode>,
    delta: (f64, f64),
}

impl Input {
    pub(crate) fn focus(&mut self, focused: bool) {
        self.focused = focused;
        if !focused {
            self.held.clear();
            self.delta = (0.0, 0.0);
            self.captured = false;
        }
    }

    pub(crate) fn is_focused(&self) -> bool {
        self.focused
    }

    pub(crate) fn set_capture(&mut self, captured: bool) {
        self.captured = captured && self.focused;
        if !captured {
            self.delta = (0.0, 0.0);
        }
    }

    pub(crate) fn is_captured(&self) -> bool {
        self.captured
    }

    pub(crate) fn key(&mut self, key: KeyCode, pressed: bool) {
        if self.focused {
            if pressed {
                self.held.insert(key);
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
        input.key(KeyCode::KeyW, false);
        assert!(!input.held(KeyCode::KeyW));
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

        input.focus(true);
        assert!(!input.is_captured());
        assert!(!input.held(KeyCode::KeyA));
        input.raw_motion(1.0, 1.0);
        assert_eq!(input.take_delta(), (0.0, 0.0));
    }
}
