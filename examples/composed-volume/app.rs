wit_bindgen::generate!({ world: "sculptor", path: "wit", generate_all });

use exports::loopkit::runtime::application::{Guest, Input};
use loopkit::runtime::gpu::{self, Command, Compute, Indirect, Render, Upload};
use std::cell::RefCell;

// The only editable data is an ordered CSG recipe, in sixteenths of a metre.
// Positive radius adds material, negative cuts. No CPU field or mesh.
const CAPACITY: usize = 128;
const LIMIT: [i16; 3] = [80, 48, 48];
const RADIUS: i16 = 14;
type Stroke = [i16; 4];

#[derive(Clone, Debug, PartialEq)]
struct Scene {
    yaw: i16,
    pitch: i16,
    brush: [i16; 3],
    strokes: Vec<Stroke>,
}

impl Default for Scene {
    fn default() -> Self {
        Self {
            yaw: 10,
            pitch: 9,
            brush: [34, 4, 28],
            strokes: vec![],
        }
    }
}

fn valid(center: &[i16]) -> bool {
    center
        .iter()
        .zip(LIMIT)
        .all(|(&x, max)| (-max..=max).contains(&x))
}

impl Scene {
    fn pack(&self) -> Vec<u8> {
        let mut bytes = b"VXL1".to_vec();
        bytes.extend(
            [
                self.yaw,
                self.pitch,
                self.brush[0],
                self.brush[1],
                self.brush[2],
                self.strokes.len() as i16,
            ]
            .into_iter()
            .chain(self.strokes.iter().flatten().copied())
            .flat_map(i16::to_le_bytes),
        );
        bytes
    }

    fn unpack(bytes: &[u8]) -> Result<Self, String> {
        let fail = || "invalid volume checkpoint".to_owned();
        let body = bytes.strip_prefix(b"VXL1").ok_or_else(fail)?;
        if body.len() < 12 || body.len() > 12 + 8 * CAPACITY || body.len() % 8 != 4 {
            return Err(fail());
        }
        let mut words = body
            .as_chunks::<2>()
            .0
            .iter()
            .copied()
            .map(i16::from_le_bytes);
        let [yaw, pitch, x, y, z, count] = std::array::from_fn(|_| words.next().unwrap());
        if !(0..360).contains(&yaw)
            || !(-55..=65).contains(&pitch)
            || !valid(&[x, y, z])
            || count as usize != words.len() / 4
        {
            return Err(fail());
        }
        let mut strokes = vec![];
        for _ in 0..count {
            let stroke: Stroke = std::array::from_fn(|_| words.next().unwrap());
            if !valid(&stroke[..3]) || stroke[3].unsigned_abs() != RADIUS as u16 {
                return Err(fail());
            }
            strokes.push(stroke);
        }
        Ok(Self {
            yaw,
            pitch,
            brush: [x, y, z],
            strokes,
        })
    }

    fn edit(&mut self, event: &Input, held: &[String]) {
        let down = |k: &str| event.keys.iter().any(|s| s == k);
        let pressed = |k: &str| down(k) && !held.iter().any(|s| s == k);
        let axis = |a, b| i16::from(down(a)) - i16::from(down(b));
        self.yaw = (self.yaw + 2 * axis("ArrowRight", "ArrowLeft")).rem_euclid(360);
        self.pitch = (self.pitch + axis("ArrowUp", "ArrowDown")).clamp(-55, 65);
        for (i, delta) in [
            axis("KeyD", "KeyA"),
            axis("KeyW", "KeyS"),
            axis("KeyE", "KeyQ"),
        ]
        .into_iter()
        .enumerate()
        {
            self.brush[i] = (self.brush[i] + delta).clamp(-LIMIT[i], LIMIT[i]);
        }
        if (down("MouseLeft") || down("MouseRight"))
            && let Some((u, v)) = event.pointer
        {
            // Unproject to the view-facing plane through the current brush.
            let [eye, pivot, right, up, forward] = self.camera();
            let depth: f32 = (0..3)
                .map(|i| forward[i] * (pivot[i] + self.brush[i] as f32 / 16.0 - eye[i]))
                .sum();
            let x = (2.0 * u - event.width as f32) / event.height as f32;
            let y = 1.0 - 2.0 * v / event.height as f32;
            for i in 0..3 {
                let p = eye[i] - pivot[i] + depth * (forward[i] + 0.4 * (x * right[i] + y * up[i]));
                self.brush[i] = ((16.0 * p).round() as i16).clamp(-LIMIT[i], LIMIT[i]);
            }
        }
        let [x, y, z] = self.brush;
        let fill = pressed("KeyF") || pressed("MouseRight");
        let burst = pressed("KeyB");
        let steps = if burst { 8 } else { 1 };
        if (fill || burst || pressed("Space") || pressed("MouseLeft"))
            && self.strokes.len() + steps <= CAPACITY
        {
            for k in 0..steps as i16 {
                let dx = if x > 0 { -k } else { k };
                let dy = if y > 0 { -k } else { k };
                let dz = if z > 0 { -k } else { k };
                self.strokes.push([
                    x + dx * 2,
                    y + dy,
                    z + dz * 6,
                    if fill { RADIUS } else { -RADIUS },
                ]);
            }
        }
    }

    fn camera(&self) -> [[f32; 3]; 5] {
        let (s, c) = (self.yaw as f64).to_radians().sin_cos();
        let (t, h) = (self.pitch as f64).to_radians().sin_cos();
        let forward = [-s * h, -t, -c * h];
        let center = [1_000_000_000.0, -750_000_000.0, 480_000_000.0];
        // Rebase on a four-metre grid around the eye *before* narrowing to f32.
        let eye: [f64; 3] = std::array::from_fn(|i| center[i] - 10.8 * forward[i]);
        let origin = eye.map(|x| (x / 4.0).floor() * 4.0);
        let local = |p: [f64; 3]| std::array::from_fn(|i| p[i] - origin[i]);
        [
            local(eye),
            local(center),
            [c, 0.0, -s],
            [-s * t, h, -c * t],
            forward,
        ]
        .map(|v| v.map(|x| x as f32))
    }
}

// Half-open dirty box in texture coordinates. Include the field's entire
// unsaturated distance band (8/16 m) and a one-texel interpolation halo.
#[derive(Debug, PartialEq)]
struct Region {
    lo: [u32; 3],
    hi: [u32; 3],
}

fn dirty(strokes: &[Stroke], size: [u32; 3], step: i32) -> Option<Region> {
    let mut lo = size;
    let mut hi = [0; 3];
    for stroke in strokes {
        for i in 0..3 {
            let p = i32::from(stroke[i]);
            let extent = i32::from(RADIUS) + 8;
            let index = |n: i32| (size[i] as i32 / 2 + n).clamp(0, size[i] as i32) as u32;
            lo[i] = lo[i].min(index((p - extent).div_euclid(step) - 1));
            hi[i] = hi[i].max(index((p + extent).div_euclid(step) + 2));
        }
    }
    (0..3).all(|i| lo[i] < hi[i]).then_some(Region { lo, hi })
}

fn write(buffer: u32, offset: u64, bytes: impl Iterator<Item = u8>) -> Command {
    Command::Write(Upload {
        buffer,
        offset,
        data: bytes.collect(),
    })
}

fn update(batch: &mut Vec<Command>, pipeline: u32, region: Region, count: u32) {
    let Region {
        lo: [x, y, z],
        hi: [a, b, c],
    } = region;
    batch.push(write(
        2,
        0,
        [x, y, z, count, a, b, c, 0]
            .into_iter()
            .flat_map(u32::to_le_bytes),
    ));
    batch.push(Command::Dispatch(Compute {
        pipeline,
        x: (a - x).div_ceil(4),
        y: (b - y).div_ceil(4),
        z: (c - z).div_ceil(4),
    }));
}

#[derive(Clone, Default)]
struct Session {
    scene: Scene,
    held: Vec<String>,
    phase: u8,
}

impl Session {
    fn plan(&mut self, event: &Input) -> Result<Vec<Command>, String> {
        if event.width == 0 || event.height == 0 {
            return Err("empty output".into());
        }
        if let Some(bytes) = &event.checkpoint {
            if self.phase != 0 {
                return Err("restore only on first frame".into());
            }
            self.scene = Scene::unpack(bytes)?;
        }
        if event.keys.iter().any(|s| s == "KeyR") && !self.held.iter().any(|s| s == "KeyR") {
            *self = Self::default();
        }
        let old = if self.phase == 0 {
            0
        } else {
            self.scene.strokes.len()
        };
        self.scene.edit(event, &self.held);
        self.held.clone_from(&event.keys);
        let new = &self.scene.strokes[old..];
        let count = self.scene.strokes.len() as u32;
        let mut batch = vec![];
        if !new.is_empty() {
            batch.push(write(
                1,
                16 * old as u64,
                new.iter()
                    .flatten()
                    .flat_map(|&x| (x as f32 / 16.0).to_le_bytes()),
            ));
        }
        const COARSE: [u32; 3] = [96, 64, 64];
        const FINE: [u32; 3] = [128, 96, 96];
        if self.phase == 0 {
            batch.push(write(5, 0, std::iter::repeat_n(0, 96 * 4)));
            update(
                &mut batch,
                0,
                Region {
                    lo: [0; 3],
                    hi: COARSE,
                },
                count,
            );
            update(
                &mut batch,
                1,
                Region {
                    lo: [0, 0, 48],
                    hi: FINE,
                },
                count,
            );
        } else {
            if let Some(r) = dirty(new, COARSE, 2) {
                update(&mut batch, 0, r, count);
            }
            if let Some(mut r) = dirty(new, FINE, 1) {
                if self.phase == 1 {
                    r.lo[2] = r.lo[2].max(48);
                }
                if r.lo[2] < r.hi[2] {
                    update(&mut batch, 1, r, count);
                }
            }
            if self.phase == 1 {
                update(
                    &mut batch,
                    1,
                    Region {
                        lo: [0; 3],
                        hi: [128, 96, 48],
                    },
                    count,
                );
            }
        }
        let [x, y, z] = self.scene.brush.map(|x| x as f32 / 16.0);
        let camera = self
            .scene
            .camera()
            .into_iter()
            .flat_map(|[x, y, z]| [x, y, z, 0.0]);
        let screen = [
            event.width as f32,
            event.height as f32,
            if self.phase == 0 { 0.0 } else { -3.0 },
            0.0,
        ];
        batch.push(write(
            0,
            0,
            camera
                .chain([x, y, z, RADIUS as f32 / 16.0])
                .chain(screen)
                .flat_map(f32::to_le_bytes),
        ));
        batch.push(write(
            3,
            0,
            [6u32, 0, 0, 0].into_iter().flat_map(u32::to_le_bytes),
        ));
        batch.push(Command::Dispatch(Compute {
            pipeline: 2,
            x: event.width.div_ceil(128),
            y: event.height.div_ceil(128),
            z: 1,
        }));
        batch.push(Command::Draw(Render {
            pipeline: 3,
            vertices: 3,
            instances: 1,
        }));
        batch.push(Command::DrawIndirect(Indirect {
            pipeline: 4,
            buffer: 3,
            offset: 0,
        }));
        if !event.keys.iter().any(|s| s == "KeyH") {
            batch.push(Command::Draw(Render {
                pipeline: 5,
                vertices: 3,
                instances: 1,
            }));
        }
        self.phase = (self.phase + 1).min(2);
        Ok(batch)
    }
}

thread_local! { static SESSION: RefCell<Session> = RefCell::default(); }
struct App;
impl Guest for App {
    fn frame(event: Input) -> Result<Vec<u8>, String> {
        SESSION.with_borrow_mut(|current| {
            let mut next = current.clone();
            let batch = next.plan(&event)?;
            gpu::submit(&batch)?;
            let reply = next.scene.pack();
            *current = next;
            Ok(reply)
        })
    }
}
export!(App);

#[cfg(test)]
mod tests;
