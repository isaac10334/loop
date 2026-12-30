//! The trusted presenter feeds readings in observation order. Only the opaque
//! session ID crosses the component boundary, never a platform key or slot.
use super::controllers::{Device, Event, Kind, Snapshot};
use std::mem;

pub(crate) const MAX_DEVICES: usize = 8;
const MAX_EVENTS: usize = 64;

#[derive(Default)]
pub(crate) struct Raw {
    pub buttons: u32,
    pub axes: [f64; 6],
}

struct Pad {
    key: u64,
    state: Device,
    // Only a reported press can have a matching release.
    armed: u32,
}

#[derive(Default)]
pub(crate) struct Queue {
    last_id: u64,
    pads: Vec<Pad>,
    events: Vec<Event>,
    overflow: bool,
}

impl Queue {
    pub(crate) fn update(&mut self, key: u64, raw: Raw) {
        if let Some(pad) = self.pads.iter_mut().find(|pad| pad.key == key) {
            let id = pad.state.id;
            let pressed = raw.buttons & !pad.state.held;
            let released = pad.armed & !raw.buttons;
            pad.armed = (pad.armed | pressed) & raw.buttons;
            pad.state = raw.device(id);
            if released != 0 {
                self.push(id, Kind::Released, released);
            }
            if pressed != 0 {
                self.push(id, Kind::Pressed, pressed);
            }
            return;
        }

        let Some(id) = self.last_id.checked_add(1) else {
            return self.overflow();
        };
        if self.pads.len() == MAX_DEVICES {
            return self.overflow();
        }
        self.last_id = id;
        self.pads.push(Pad {
            key,
            state: raw.device(id),
            armed: 0,
        });
        self.push(id, Kind::Connected, 0);
    }

    pub(crate) fn remove(&mut self, key: u64) {
        if let Some(index) = self.pads.iter().position(|pad| pad.key == key) {
            let id = self.pads.remove(index).state.id;
            self.events
                .retain(|event| event.id != id || matches!(event.kind, Kind::Connected));
            self.push(id, Kind::Disconnected, 0);
        }
    }

    fn push(&mut self, id: u64, kind: Kind, buttons: u32) {
        if self.events.len() == MAX_EVENTS {
            self.overflow();
        } else if !self.overflow {
            self.events.push(Event { id, kind, buttons });
        }
    }

    pub(crate) fn overflow(&mut self) {
        // Discard the incomplete interval. The next sample resynchronizes all
        // devices from held state without fabricating button transitions.
        self.events.clear();
        self.overflow = true;
    }

    pub(crate) fn reset(&mut self) {
        self.pads.clear();
        self.events.clear();
        self.overflow = false;
    }

    pub(crate) fn sample(&mut self) -> Snapshot {
        if self.overflow {
            for pad in &mut self.pads {
                pad.armed = 0;
            }
        }
        Snapshot {
            granted: true,
            overflow: mem::take(&mut self.overflow),
            devices: self.pads.iter().map(|pad| pad.state).collect(),
            events: mem::take(&mut self.events),
        }
    }
}

impl Raw {
    fn device(self, id: u64) -> Device {
        let [lx, ly, rx, ry, lt, rt] = self.axes.map(|axis| {
            if axis.is_finite() {
                axis.clamp(-1.0, 1.0)
            } else {
                0.0
            }
        });
        Device {
            id,
            held: self.buttons,
            left: stick(lx, ly),
            right: stick(rx, ry),
            triggers: (rescale(lt, 0.05), rescale(rt, 0.05)),
        }
    }
}

fn rescale(value: f64, dead_zone: f64) -> f32 {
    ((value - dead_zone) / (1.0 - dead_zone)).clamp(0.0, 1.0) as f32
}

fn stick(x: f64, y: f64) -> (f32, f32) {
    let length = x.hypot(y);
    if length <= 0.15 {
        return (0.0, 0.0);
    }
    let scale = f64::from(rescale(length, 0.15)) / length;
    ((x * scale) as f32, (y * scale) as f32)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn buttons(buttons: u32) -> Raw {
        Raw {
            buttons,
            ..Raw::default()
        }
    }

    #[test]
    fn replay_unplug_and_remap_without_transferring_a_binding() {
        fn replay() -> Vec<Snapshot> {
            let mut queue = Queue::default();
            queue.update(90, buttons(1));
            queue.update(20, buttons(0));
            let start = queue.sample();
            queue.update(90, buttons(0)); // held before connection
            queue.update(20, buttons(1));
            queue.update(90, buttons(2));
            queue.remove(90); // drop only this device's pending press
            queue.remove(90);
            queue.update(90, buttons(2)); // same key, new connection
            let unplug = queue.sample();
            queue.update(90, buttons(0));
            queue.update(20, buttons(1)); // still held after remapping
            let quiet = queue.sample();
            queue.update(20, buttons(2));
            queue.update(90, buttons(2));
            vec![start, unplug, quiet, queue.sample()]
        }

        let frames = replay();
        assert_eq!(
            serde_json::to_vec(&frames).unwrap(),
            serde_json::to_vec(&replay()).unwrap()
        );
        let start = &frames[0];
        assert_eq!(start.events.len(), 2);
        assert!(
            start
                .events
                .iter()
                .all(|event| matches!(event.kind, Kind::Connected))
        );
        assert_eq!(start.devices[0].held, 1);
        let retired = start.devices[0].id;
        let bound = start.devices[1].id;
        let unplug = &frames[1];
        assert_eq!(unplug.devices.len(), 2);
        assert_eq!(unplug.devices[0].id, bound);
        assert!(unplug.devices[1].id > bound);
        assert_eq!(unplug.devices[1].held, 2);
        assert!(matches!(unplug.events.as_slice(), [
            Event { id, kind: Kind::Pressed, buttons: 1 },
            Event { id: old, kind: Kind::Disconnected, buttons: 0 },
            Event { kind: Kind::Connected, .. },
        ] if *id == bound && *old == retired));
        assert!(frames[2].events.is_empty());

        // A downstream remap changes only which future presses are consumed.
        let presses = |frame: &Snapshot, device: u64, mask: u32| {
            frame
                .events
                .iter()
                .filter(|edge| {
                    edge.id == device
                        && matches!(edge.kind, Kind::Pressed)
                        && edge.buttons & mask != 0
                })
                .count()
        };
        assert_eq!(presses(unplug, bound, 1), 1);
        assert_eq!(presses(&frames[2], bound, 2), 0);
        assert_eq!(presses(&frames[3], bound, 2), 1);
        assert_eq!(presses(&frames[3], retired, 2), 0);
        assert!(matches!(frames[3].events[0].kind, Kind::Released));
    }

    #[test]
    fn blur_clears_edges_and_does_not_reuse_an_id() {
        let mut queue = Queue::default();
        queue.update(0, buttons(0));
        let old = queue.sample().devices[0].id;
        queue.update(0, buttons(1));
        queue.reset();
        let empty = queue.sample();
        assert!(empty.devices.is_empty() && empty.events.is_empty());
        queue.update(0, buttons(1));
        let resumed = queue.sample();
        assert!(resumed.devices[0].id > old);
        assert!(matches!(
            resumed.events.as_slice(),
            [Event {
                kind: Kind::Connected,
                ..
            }]
        ));
        queue.update(0, buttons(0));
        assert!(queue.sample().events.is_empty());
    }

    #[test]
    fn full_batch_then_overflow_resynchronizes_without_partial_edges() {
        let mut queue = Queue::default();
        queue.update(0, buttons(0));
        queue.sample();
        for i in 0..MAX_EVENTS {
            queue.update(0, buttons(u32::from(i % 2 == 0)));
        }
        let full = queue.sample();
        assert!(!full.overflow);
        assert_eq!(full.events.len(), MAX_EVENTS);
        for i in 0..=MAX_EVENTS {
            queue.update(0, buttons(u32::from(i % 2 == 0)));
        }
        let lost = queue.sample();
        assert!(lost.overflow && lost.events.is_empty());
        assert_eq!(lost.devices[0].held, 1);
        queue.update(0, buttons(0));
        let recovered = queue.sample();
        assert!(!recovered.overflow && recovered.events.is_empty());
        for key in 1..=MAX_DEVICES as u64 {
            queue.update(key, buttons(0));
        }
        let excess = queue.sample();
        assert!(excess.overflow);
        assert_eq!(excess.devices.len(), MAX_DEVICES);
        assert_eq!(excess.devices[0].id, full.devices[0].id);
    }

    #[test]
    fn radial_dead_zone_preserves_direction_and_bounds_malformed_values() {
        let mut queue = Queue::default();
        queue.update(
            0,
            Raw {
                buttons: 0,
                axes: [0.1, -0.1, 1.0, -1.0, 0.05, 0.525],
            },
        );
        let pad = queue.sample().devices[0];
        assert_eq!(pad.left, (0.0, 0.0));
        assert_eq!(pad.triggers, (0.0, 0.5));
        assert_eq!(pad.right.0, -pad.right.1);
        assert!((pad.right.0.hypot(pad.right.1) - 1.0).abs() < 1e-6);
        queue.update(
            0,
            Raw {
                buttons: 0,
                axes: [-0.575, 0.0, f64::INFINITY, f64::NAN, -1.0, 2.0],
            },
        );
        let state = queue.sample();
        assert!(state.events.is_empty());
        assert_eq!(state.devices[0].left, (-0.5, 0.0));
        assert_eq!(state.devices[0].right, (0.0, 0.0));
        assert_eq!(state.devices[0].triggers, (0.0, 1.0));
    }
}
