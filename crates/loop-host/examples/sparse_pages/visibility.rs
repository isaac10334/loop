//! Run with cargo run --locked -p loop-host --features loop-gpu --example sparse_pages -- --visibility
//! Each point occupies one 6.25 cm grid cell. The camera looks along +Z with
//! a 90 degree square frustum. The eight pixels show stable IDs and LODs in
//! resident order. Indirect work is bounded by the producer, not host metering.
//! The direct route needs vertex storage but no compute or indirect grant.

use super::proof::{available, check_bytes, limits};
use anyhow::{Result, ensure};
use loop_host::runtime::graphics::{Budget, Command, Program, Session};
use serde_json::json;

type Row = [i32; 4];
type Scene = [Row; 9]; // Camera and capacity, followed by eight positions and IDs.

const START: Scene = [
    [0, 0, 0, 8],
    [-1, 0, 1, 41],
    [17, 0, 16, 5],
    [16, 0, 16, 73],
    [0, -17, 17, 12],
    [0, 65, 64, 29],
    [0, 64, 64, 8],
    [0, 0, 65, 99],
    [0, 0, 0, 3],
];

fn route() -> [(&'static str, Scene, u64); 10] {
    let mut full = START;
    for point in &mut full[1..] {
        point[..3].copy_from_slice(&[0, 0, 16]);
    }
    let mut shifted = START;
    // A one-cell difference here would disappear in absolute f32 coordinates.
    for row in &mut shifted {
        row[0] += 1_000_000_000;
        row[1] -= 900_000_000;
        row[2] += 800_000_000;
    }
    let mut edited = shifted;
    edited[2][0] -= 1;
    let mut moved = edited;
    moved[0][2] += 1;
    let mut overflow = edited;
    overflow[0][3] = 2;
    let mut empty = edited;
    empty[0][2] += 66;
    let mut zero = edited;
    zero[0][3] = 0;
    [
        ("full", full, 144),
        ("planes", START, 128),
        ("rebase", shifted, 144),
        ("edit", edited, 16),
        ("move", moved, 16),
        ("overflow", overflow, 16),
        ("repeat", overflow, 0),
        ("empty", empty, 16),
        ("zero capacity", zero, 16),
        ("restore", edited, 16),
    ]
}

#[derive(Debug, PartialEq)]
struct Selection {
    counts: [u32; 4],
    args: [u32; 16],
    refined: [u32; 8],
}

fn oracle(scene: &Scene) -> Selection {
    let [cx, cy, cz, capacity] = scene[0].map(i64::from);
    let visible: Vec<_> = scene[1..]
        .iter()
        .filter_map(|row| {
            let [x, y, z, id] = row.map(i64::from);
            let depth = z - cz;
            ((1..=64).contains(&depth)
                && (cx - depth..=cx + depth).contains(&x)
                && (cy - depth..=cy + depth).contains(&y))
            .then_some((id as u32, depth as u32))
        })
        .collect();
    let total = visible.len() as u32;
    let n = total.min(capacity.clamp(0, 8) as u32);
    let mut args = [0; 16];
    args[..8].copy_from_slice(&[n, 1, 1, 0, n * 6, 1, 0, 0]);
    let mut refined = [0; 8];
    for (i, &(id, depth)) in visible.iter().take(n as usize).enumerate() {
        args[8 + i] = id << 8 | depth;
        refined[i] = id << 8 | if depth > 16 { 2 } else { 1 };
    }
    Selection {
        counts: [total, n, total - n, 0],
        args,
        refined,
    }
}

fn bytes(words: &[u32]) -> Vec<u8> {
    words.iter().copied().flat_map(u32::to_le_bytes).collect()
}

impl Selection {
    fn direct(&self) -> [Command; 2] {
        [
            Command::Write {
                buffer: 0,
                offset: 0,
                data: bytes(&self.refined),
            },
            // One vertex opens a clear pass without completing a triangle.
            Command::Draw {
                pipeline: 0,
                vertices: self.args[4].max(1),
                instances: 1,
            },
        ]
    }

    fn pixels(&self) -> Vec<u8> {
        self.refined
            .iter()
            .flat_map(|&word| {
                if word == 0 {
                    [0; 4]
                } else {
                    [(word >> 8) as u8, word as u8, 0, 255]
                }
            })
            .collect()
    }
}

fn indirect(scene: &Scene, resident: Option<&Scene>) -> Vec<Command> {
    let mut commands = Vec::new();
    for (i, row) in scene.iter().enumerate() {
        if resident.is_none_or(|previous| previous[i] != *row) {
            commands.push(Command::Write {
                buffer: 0,
                offset: i as u64 * 16,
                data: row.iter().copied().flat_map(i32::to_le_bytes).collect(),
            });
        }
    }
    commands.extend([
        Command::Dispatch {
            pipeline: 0,
            groups: [1, 1, 1],
        },
        Command::DispatchIndirect {
            pipeline: 1,
            buffer: 1,
            offset: 0,
        },
        Command::DrawIndirect {
            pipeline: 2,
            buffer: 1,
            offset: 16,
        },
    ]);
    commands
}

fn budget(indirect: bool) -> Budget {
    Budget {
        max_workgroups: 9,
        max_vertices: 48,
        max_write_bytes: 144,
        ..limits(indirect)
    }
}

fn program(indirect: bool) -> Result<Program> {
    let mut buffers = vec![];
    let mut shaders = vec![];
    let mut pipelines = vec![];
    if indirect {
        buffers.extend([
            json!({"size":144,"usage":["storage","copy-dst"]}),
            json!({"size":64,"usage":["storage","indirect","copy-src"]}),
            json!({"size":16,"usage":["storage","copy-src"]}),
            json!({"size":32,"usage":["storage","copy-src"]}),
        ]);
        shaders.extend([include_str!("select.wgsl"), include_str!("refine.wgsl")]);
        pipelines.extend([
            json!({"kind":"compute","shader":0,"entry":"compact","bindings":[
                {"binding":0,"type":"read-only-storage","buffer":0},
                {"binding":1,"type":"storage","buffer":1},
                {"binding":2,"type":"storage","buffer":2}]}),
            json!({"kind":"compute","shader":1,"entry":"refine","bindings":[
                {"binding":0,"type":"read-only-storage","buffer":1},
                {"binding":1,"type":"storage","buffer":3}]}),
        ]);
    } else {
        buffers.push(json!({"size":32,"usage":["storage","copy-dst"]}));
    }
    shaders.push(include_str!("strip.wgsl"));
    pipelines.push(
        json!({"kind":"render","shader":shaders.len()-1,"vertex":"vs","fragment":"fs",
        "bindings":[{"binding":0,"type":"read-only-storage","buffer":if indirect {3} else {0}}]}),
    );
    Ok(serde_json::from_value(
        json!({"version":1,"width":8,"height":1,
        "buffers":buffers,"shaders":shaders,"pipelines":pipelines}),
    )?)
}

pub fn run() -> Result<()> {
    let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
        backends: wgpu::Backends::VULKAN,
        ..wgpu::InstanceDescriptor::new_without_display_handle()
    });
    let adapter = pollster::block_on(instance.request_adapter(&Default::default()))?;
    let flags = adapter.get_downlevel_capabilities().flags;
    ensure!(
        flags.contains(wgpu::DownlevelFlags::VERTEX_STORAGE),
        "vertex storage required"
    );
    let info = adapter.get_info();
    println!("{} {} {}", info.name, info.driver, info.driver_info);
    let (device, queue) = pollster::block_on(adapter.request_device(&Default::default()))?;
    let mut direct = Session::from_device(
        &program(false)?,
        budget(false),
        device.clone(),
        queue.clone(),
    )?;
    let mut gpu = if available(flags, budget(true)) {
        Some(Session::from_device(
            &program(true)?,
            budget(true),
            device,
            queue,
        )?)
    } else {
        println!("direct only: indirect qualification skipped");
        None
    };
    let mut resident = None;
    for (name, scene, upload) in route() {
        let expected = oracle(&scene);
        direct.submit(&expected.direct())?;
        let pixels = direct.read_rgba8()?;
        ensure!(
            pixels == expected.pixels(),
            "{name}: direct pixels {pixels:?}"
        );
        if let Some(session) = &mut gpu {
            let before = session.stats();
            session.submit(&indirect(&scene, resident.as_ref()))?;
            resident = Some(scene);
            ensure!(
                session.stats().write_bytes - before.write_bytes == upload,
                "{name}: upload"
            );
            ensure!(session.stats().readback_bytes == before.readback_bytes);
            check_bytes(session, 1, &bytes(&expected.args))?;
            check_bytes(session, 2, &bytes(&expected.counts))?;
            // A smaller draw leaves the unused tail resident but unreachable.
            let kept = expected.counts[1] as usize;
            if kept > 0 {
                check_bytes(session, 3, &bytes(&expected.refined[..kept]))?;
            }
            ensure!(session.read_rgba8()? == pixels, "{name}: indirect draw");
        }
        println!("{name}: visible/kept/dropped {:?}", &expected.counts[..3]);
    }
    if let Some(session) = gpu {
        ensure!(session.stats().pipeline_builds == 3);
        println!("matched compacted IDs, counts, indirect arguments, LODs and pixels");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn planes_rebase_edit_motion_and_overflow() {
        let cases = route().map(|(_, scene, _)| oracle(&scene));
        let [
            full,
            planes,
            shifted,
            edited,
            moved,
            overflow,
            repeat,
            empty,
            zero,
            restore,
        ] = cases;
        assert_eq!(
            planes.refined,
            [
                41 * 256 + 1,
                73 * 256 + 1,
                12 * 256 + 2,
                8 * 256 + 2,
                0,
                0,
                0,
                0
            ]
        );
        assert_eq!(full.counts, [8, 8, 0, 0]);
        assert_eq!(planes, shifted);
        assert_eq!(
            edited.refined,
            [
                41 * 256 + 1,
                5 * 256 + 1,
                73 * 256 + 1,
                12 * 256 + 2,
                8 * 256 + 2,
                0,
                0,
                0
            ]
        );
        assert_eq!(edited, restore);
        assert_eq!(moved.refined, [99 * 256 + 2, 0, 0, 0, 0, 0, 0, 0]);
        assert_eq!(overflow.counts, [5, 2, 3, 0]);
        assert_eq!(
            overflow.refined,
            [41 * 256 + 1, 5 * 256 + 1, 0, 0, 0, 0, 0, 0]
        );
        assert_eq!(overflow, repeat);
        assert_eq!(empty.counts, [0; 4]);
        assert_eq!(zero.counts, [5, 0, 5, 0]);
        assert_eq!(empty.pixels(), zero.pixels());
    }

    #[test]
    fn validate_programs_and_bound_work() -> Result<()> {
        for enabled in [false, true] {
            program(enabled)?.validate(budget(enabled))?;
        }
        let mut resident = None;
        for (_, scene, upload) in route() {
            let batch = indirect(&scene, resident.as_ref());
            assert_eq!(batch.len() as u64, upload / 16 + 3);
            assert!(matches!(
                &batch[batch.len() - 3..],
                [
                    Command::Dispatch {
                        groups: [1, 1, 1],
                        ..
                    },
                    Command::DispatchIndirect {
                        buffer: 1,
                        offset: 0,
                        ..
                    },
                    Command::DrawIndirect {
                        buffer: 1,
                        offset: 16,
                        ..
                    }
                ]
            ));
            resident = Some(scene);
        }
        let mut full = [[0, 0, 1, 1]; 9];
        full[0] = [0, 0, 0, i32::MAX];
        assert_eq!(&oracle(&full).args[..8], &[8, 1, 1, 0, 48, 1, 0, 0]);
        assert!(!available(wgpu::DownlevelFlags::all(), budget(false)));
        Ok(())
    }
}
