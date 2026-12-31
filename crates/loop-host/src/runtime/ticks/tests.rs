use super::{Change::*, *};

pub(crate) fn trace() -> Vec<Event> {
    let down = Button {
        action: 0,
        down: true,
    };
    let up = Button {
        action: 0,
        down: false,
    };
    [
        (0, Focus(true)),
        (1, Capture(true)),
        (1000, down),
        (2000, up),
        (3000, down),
        (4000, up),
        (8333, Look { dx: 5, dy: -1 }),
        (8334, down),
        (25000, up),
        (25000, down),
        (110000, Look { dx: -2, dy: 1 }),
        (155000, Focus(false)),
        (156000, down),
        (160000, Look { dx: 99, dy: 99 }),
        (200000, Focus(true)),
        (201000, Look { dx: 99, dy: 99 }),
        (210000, Capture(true)),
        (220000, Look { dx: 7, dy: -4 }),
        (300000, down),
        (600000, up),
        (760000, down),
        (761000, up),
    ]
    .into_iter()
    .map(|(us, change)| Event { us, change })
    .collect()
}

// Application policy in the fixture, independent of how often it is drawn.
#[derive(Default, Debug, Serialize, Deserialize, PartialEq)]
pub(crate) struct World {
    seed: u32,
    focused: bool,
    captured: bool,
    held: bool,
    presses: u32,
    look: [i64; 2],
    previous: i64,
    position: i64,
}

impl World {
    pub(crate) fn start() -> Self {
        Self {
            seed: 47,
            ..Self::default()
        }
    }

    pub(crate) fn step(&mut self, tick: u64, events: &[Event]) {
        self.previous = self.position;
        for event in events {
            assert_eq!(event.tick(), u128::from(tick));
            match event.change {
                Focus(on) => {
                    self.focused = on;
                    if !on {
                        self.held = false;
                        self.captured = false;
                    }
                }
                Capture(on) => self.captured = on && self.focused,
                Button { action: 0, down } if self.focused => {
                    self.presses += u32::from(down && !self.held);
                    self.held = down;
                }
                Look { dx, dy } if self.captured => {
                    self.look[0] += i64::from(dx);
                    self.look[1] += i64::from(dy);
                    self.position += i64::from(dx);
                }
                _ => {}
            }
        }
        self.seed = self.seed.wrapping_mul(1664525).wrapping_add(1013904223);
        if self.held {
            self.position += i64::from(self.seed >> 31);
        }
    }

    pub(crate) fn draw(&self, alpha: f64) -> f64 {
        self.previous as f64 + alpha * (self.position - self.previous) as f64
    }

    pub(crate) fn hash(&self) -> String {
        crate::profile::digest(&serde_json::to_vec(self).unwrap())
    }
}

#[test]
fn cadence_stalls_pause_and_restart() -> Result<()> {
    let mut reference = World::start();
    let events = trace();
    let hashes: Vec<_> = (0..120)
        .map(|tick| {
            let row: Vec<_> = events
                .iter()
                .copied()
                .filter(|e| e.us * 120 / 1_000_000 == tick)
                .collect();
            reference.step(tick, &row);
            reference.hash()
        })
        .collect();
    assert_eq!(
        (reference.presses, reference.look, reference.held),
        (6, [10, -4], false)
    );
    for hz in [30, 60, 120, 144] {
        for stall in [false, true] {
            let mut world = World::start();
            let mut replay = Replay::new(120, 0, trace())?;
            let mut dropped = 0;
            let mut max_latency = 0;
            let mut delivered = vec![];
            let mut frame = 0u64;
            let mut restored = false;
            let mut wall = 0;
            while replay.next_tick() < 120 {
                frame += 1;
                let at = |n| n * 1_000_000_000u64 / hz;
                let delta = if stall && frame == 4 {
                    250_000_000
                } else {
                    at(frame) - at(frame - 1)
                };
                if frame == 6 {
                    let before = replay.next_tick();
                    let paused = replay.advance(Duration::from_secs(5), true, |_, _| panic!());
                    assert_eq!(
                        (paused.steps, paused.dropped, replay.next_tick()),
                        (0, 0, before)
                    );
                }
                wall += delta;
                let draw = replay.advance(Duration::from_nanos(delta), false, |tick, row| {
                    for event in row {
                        max_latency =
                            max_latency.max(wall - dropped * 1_000_000_000 / HZ - event.us * 1000);
                    }
                    delivered.extend_from_slice(row);
                    world.step(tick, row);
                    assert_eq!(
                        world.hash(),
                        hashes[tick as usize],
                        "tick {tick} at {hz} Hz"
                    );
                });
                dropped += draw.dropped as u64;
                assert!(draw.steps <= 8 && (0.0..1.0).contains(&draw.alpha));
                let _view = world.draw(draw.alpha);
                if !restored && replay.next_tick() >= 48 {
                    let checkpoint = serde_json::to_vec(&(replay.next_tick(), &world))?;
                    let (next, state) = serde_json::from_slice(&checkpoint)?;
                    world = state;
                    replay = Replay::new(120, next, trace())?;
                    wall = (next + dropped) * 1_000_000_000 / HZ;
                    restored = true;
                }
            }
            assert_eq!(delivered, events);
            assert_eq!(dropped, if stall { 22 } else { 0 });
            println!(
                "{hz} Hz dropped={dropped} max scripted delivery={} us hash={}",
                max_latency / 1000,
                world.hash()
            );
        }
    }
    Ok(())
}

#[test]
fn rejects_invalid_traces() {
    let event = Event {
        us: 0,
        change: Focus(false),
    };
    assert!(Replay::new(1, 2, vec![]).is_err());
    assert!(Replay::new(1, 0, vec![event; 257]).is_err());
    assert!(
        Replay::new(
            1,
            0,
            vec![Event {
                us: u64::MAX,
                ..event
            }]
        )
        .is_err()
    );
    assert!(Replay::new(1, 0, vec![Event { us: 1, ..event }, event]).is_err());
}

#[test]
fn phase_and_edges_survive_a_pause() -> Result<()> {
    let mut replay = Replay::new(120, 0, trace())?;
    let half = replay.advance(Duration::from_micros(4000), false, |_, _| panic!());
    assert_eq!(half.alpha, 0.48);
    let paused = replay.advance(Duration::MAX, true, |_, _| panic!());
    assert_eq!(paused.alpha, half.alpha);
    let batch = replay.advance(
        Duration::from_millis(250),
        false,
        |tick, events| match tick {
            0 => assert_eq!(events.last().unwrap().us, 8333),
            1 => assert_eq!(events.first().unwrap().us, 8334),
            3 => assert_eq!(events, &trace()[8..10]),
            _ => assert!(events.is_empty()),
        },
    );
    assert_eq!(
        (batch.steps, batch.dropped, batch.alpha),
        (8, 22, half.alpha)
    );
    assert_eq!(
        replay.advance(Duration::ZERO, false, |_, _| panic!()).steps,
        0
    );
    Ok(())
}
