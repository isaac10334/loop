#![cfg(feature = "loop-gpu")]

use anyhow::{Result, ensure};
use loop_host::runtime::graphics::{
    Budget, Buffer, Command, Filter, Program, TextureUsage, Usage,
    graph::{Color, Count, Format, Graph, Node, Port, Target, View, Work},
};
use std::time::{Duration, Instant};

const FULLSCREEN: &str = include_str!("graphics_graph/fullscreen.wgsl");
const POST: &str = include_str!("graphics_graph/post.wgsl");
const TEMPORAL: &str = "
    @group(0) @binding(3) var history: texture_2d<f32>;
    @fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
        let xy = vec2u(p.xy);
        return mix(resolve(xy), textureLoad(history, xy, 0), 0.5);
    }";
const SPATIAL: &str = "
    @fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
        return resolve(vec2u(p.xy));
    }";
const TRANSLUCENT: &str = "
    @fragment fn fs() -> @location(0) vec4f { return vec4f(0., 0.5, 0., 0.5); }";
const UI: &str = "
    @group(0) @binding(0) var image: texture_2d<f32>;
    @fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
        if (p.y < 1.) { return vec4f(1., 1., 0., 1.); }
        return vec4f(textureLoad(image, vec2u(p.xy), 0).rgb, 1.);
    }";

fn graph(width: u32, height: u32, full: bool) -> Graph {
    use Port::*;
    let base = Program {
        version: 1,
        width,
        height,
        buffers: vec![
            Buffer {
                size: 4 * 4096,
                usage: vec![Usage::Storage, Usage::CopyDst],
            },
            Buffer {
                size: 16,
                usage: vec![Usage::Storage],
            },
            Buffer {
                size: 28,
                usage: vec![Usage::Storage, Usage::Indirect, Usage::CopySrc],
            },
        ],
        textures: vec![loop_host::runtime::graphics::Texture {
            size: [4, 1, 2],
            usage: vec![TextureUsage::Storage, TextureUsage::Sampled],
        }],
        samplers: vec![Filter::Nearest],
        shaders: vec![
            include_str!("graphics_graph/compact.wgsl").into(),
            include_str!("graphics_graph/fill.wgsl").into(),
            include_str!("graphics_graph/scene.wgsl").into(),
            format!("{FULLSCREEN}{TRANSLUCENT}"),
            format!(
                "{FULLSCREEN}{POST}{}",
                if full { TEMPORAL } else { SPATIAL }
            ),
            format!("{FULLSCREEN}{UI}"),
        ],
        pipelines: vec![],
    };
    let scene = Target {
        size: [width, height],
        layers: 1,
        mips: 1,
        format: Format::Hdr,
        history: false,
    };
    let array = Target {
        size: [width * 2, height * 2],
        layers: 2,
        mips: 2,
        ..scene
    };
    let targets = vec![
        scene,
        array,
        Target {
            format: Format::Depth,
            ..array
        },
        Target {
            history: full,
            ..scene
        },
    ];
    let slice = |target, level, previous| View::Slice {
        target,
        layer: level,
        mip: level,
        previous,
    };
    let hdr = slice(0, 0, false);
    let aux = slice(1, 1, false);
    let depth = slice(2, 1, false);
    let post = slice(3, 0, false);
    let mut resolve = vec![Sample(hdr), Sample(aux), Sample(depth)];
    if full {
        resolve.push(Sample(slice(3, 0, true)));
    }
    let count = |offset, direct| {
        if full {
            Count::Indirect { buffer: 2, offset }
        } else {
            Count::Direct(direct)
        }
    };
    let clear = |view| Color {
        view,
        load: false,
        blend: false,
    };
    let raster = |shader, ports, colors, depth, draw| Node {
        shader,
        ports,
        work: Work::Raster {
            vertex: "vs".into(),
            fragment: "fs".into(),
            colors,
            depth,
            draw,
        },
    };
    let triangle = Count::Direct([3, 1, 1]);
    let passes = vec![
        Node {
            shader: 0,
            ports: vec![Read(0), Write(1), Write(2)],
            work: Work::Compute {
                entry: "compact".into(),
                groups: Count::Direct([1, 1, 1]),
            },
        },
        Node {
            shader: 1,
            ports: vec![Read(0), Read(1), Store(0)],
            work: Work::Compute {
                entry: "fill".into(),
                groups: count(0, [4, 1, 1]),
            },
        },
        raster(
            2,
            vec![Read(1), Texture(0), Sampler(0)],
            vec![clear(hdr), clear(aux)],
            Some(depth),
            count(12, [3, 4, 1]),
        ),
        raster(
            3,
            vec![],
            vec![Color {
                view: hdr,
                load: true,
                blend: true,
            }],
            None,
            triangle,
        ),
        raster(4, resolve, vec![clear(post)], None, triangle),
        raster(
            5,
            vec![Sample(post)],
            vec![clear(View::Output)],
            None,
            triangle,
        ),
    ];
    Graph {
        base,
        targets,
        passes,
        inputs: vec![0],
    }
}

#[test]
fn reduced_profile_fits_without_indirect_or_history() -> Result<()> {
    let limited = Budget {
        allow_indirect: false,
        ..Budget::default()
    };
    let full = graph(16, 8, true);
    assert!(full.validate(limited).is_err());
    let reduced = graph(16, 8, false).validate(limited)?;
    assert_eq!(full.validate(Budget::default())?, reduced + 16 * 8 * 8);
    Ok(())
}

fn write(page: u64, value: u32) -> Command {
    Command::Write {
        buffer: 0,
        offset: page * 4096,
        data: value.to_le_bytes().to_vec(),
    }
}

// Recompute every pixel directly from authoritative inputs. No GPU list,
// argument buffer, sampled texture or captured pixel feeds this reference.
fn reference(size: [u32; 2], pages: [u32; 4], history: &mut [[f32; 3]; 4], full: bool) -> Vec<u8> {
    for (rgb, value) in history.iter_mut().zip(pages) {
        let current = if value == 0 {
            [0., 0.25, 1.]
        } else {
            [value as f32 / 255., 0.5, 0.25]
        };
        for (channel, value) in rgb.iter_mut().zip(current) {
            *channel = if full {
                (*channel + value) * 0.5
            } else {
                value
            };
        }
    }
    let mut pixels = vec![];
    for y in 0..size[1] {
        for x in 0..size[0] {
            let [r, g, b] = history[x as usize % 4].map(|v| (v * 255.).round() as u8);
            pixels.extend(if y == 0 {
                [255, 255, 0, 255]
            } else {
                [r, g, b, 255]
            });
        }
    }
    pixels
}

fn replay(size: [u32; 2], full: bool, lose_device: bool) -> Result<Vec<u8>> {
    let budget = Budget {
        allow_indirect: full,
        max_in_flight: 2,
        ..Budget::default()
    };
    let graph = graph(size[0], size[1], full);
    let resident = graph.validate(budget)?;
    let mut loss = None;
    let mut session = if lose_device {
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
            backends: wgpu::Backends::VULKAN,
            ..wgpu::InstanceDescriptor::new_without_display_handle()
        });
        let adapter = pollster::block_on(instance.request_adapter(&Default::default()))?;
        let (device, queue) = pollster::block_on(adapter.request_device(&Default::default()))?;
        let (tx, rx) = std::sync::mpsc::channel();
        device.set_device_lost_callback(move |reason, _| {
            let _ = tx.send(reason);
        });
        loss = Some((device.clone(), rx));
        graph.from_device(budget, device, queue)?
    } else {
        graph.open(budget)?
    };
    assert!(
        session
            .frame(&[Command::Write {
                buffer: 2,
                offset: 0,
                data: vec![0; 4]
            }])
            .is_err()
    );
    assert!(
        session
            .frame(&[Command::Dispatch {
                pipeline: 0,
                groups: [1; 3]
            }])
            .is_err()
    );
    let initial = session.stats();
    assert_eq!(initial.resident_bytes, resident);
    assert_eq!(initial.pipeline_builds, graph.passes.len() as u64);
    let mut history = [[0.; 3]; 4];
    let mut pages = [255, 0, 63, 200];
    let mut upload = 0;
    let mut misses = 0;
    let mut elapsed = vec![];
    let mut pixels = vec![];
    for frame in 0..4 {
        let writes = match frame {
            0 => pages
                .iter()
                .enumerate()
                .map(|(i, &v)| write(i as u64, v))
                .collect::<Vec<_>>(),
            1 => {
                // An invalid suffix must leave the first page and parity untouched.
                assert!(session.frame(&[write(0, 0), write(4, 100)]).is_err());
                pages[1] = 129;
                vec![write(1, pages[1])]
            }
            2 => {
                pages[0] = 0;
                vec![write(0, 0)]
            }
            _ => vec![],
        };
        upload += 4 * writes.len() as u64;
        let start = Instant::now();
        session.frame(&writes)?;
        pixels = session.read_rgba8()?;
        let time = start.elapsed();
        misses += usize::from(time > Duration::from_secs_f64(1. / 60.));
        elapsed.push(time.as_micros());
        let expected = reference(size, pages, &mut history, full);
        assert_eq!(pixels.len(), expected.len());
        for (i, (&actual, expected)) in pixels.iter().zip(expected).enumerate() {
            ensure!(
                actual.abs_diff(expected) <= 1,
                "full={full} {size:?} frame {frame} channel {i}: {actual} vs {expected}"
            );
        }
        let stats = session.stats();
        assert_eq!(stats.write_bytes, upload);
        assert_eq!(stats.resident_bytes, resident);
        assert_eq!(stats.pipeline_builds, initial.pipeline_builds);
        assert_eq!(stats.submissions, frame + 1);
        if frame == 0 {
            assert!(session.request_summary(2, 0, 65540).is_err());
            session.request_summary(2, 0, 28)?;
            assert!(session.request_summary(2, 0, 4).is_err());
        } else if frame == 1 {
            // The next submission changed the count to four. Our snapshot is
            // still the three-active-page dispatch and draw from frame zero.
            let deadline = Instant::now() + Duration::from_secs(5);
            let bytes = loop {
                if let Some(bytes) = session.poll_summary()? {
                    break bytes;
                }
                ensure!(Instant::now() < deadline, "summary timeout");
                std::thread::yield_now();
            };
            let expected: Vec<u8> = [3u32, 1, 1, 3, 3, 0, 0]
                .into_iter()
                .flat_map(u32::to_le_bytes)
                .collect();
            assert_eq!(bytes, expected);
        }
    }
    assert_eq!(
        session.stats().readback_bytes,
        u64::from(size[1]) * 256 * 4 + 28
    );
    eprintln!(
        "{} full={full} {size:?} {:?} host submit through blocking capture (us) {elapsed:?}, 60 Hz misses {misses}/4; no GPU timestamps",
        session.adapter(),
        session.stats()
    );
    // Retire with a pending mapping and no synchronous capture of this frame.
    session.frame(&[])?;
    session.request_summary(2, 0, 4)?;
    if let Some((device, rx)) = loss {
        device.destroy();
        device.poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: Some(Duration::from_secs(5)),
        })?;
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(5))?,
            wgpu::DeviceLostReason::Destroyed
        );
    }
    Ok(pixels)
}

#[test]
#[ignore = "requires a live Vulkan device"]
fn recover_multipass_history_and_compare_reduced() -> Result<()> {
    let before = replay([16, 8], true, true)?;
    // New device, resources and zero history. Simulates host-directed recovery,
    // without forcing a driver reset. Replay authoritative edits from scratch.
    assert_eq!(replay([16, 8], true, false)?, before);
    replay([19, 11], true, false)?;
    replay([16, 8], false, false)?;
    Ok(())
}

#[test]
fn require_exact_shader_access() {
    let budget = Budget::default();
    let full = graph(16, 8, true);
    let mut bad = full.clone();
    bad.base.shaders[0] = bad.base.shaders[0].replace("args[0] = n", "args[0] = n + args[0]");
    assert!(format!("{:#}", bad.validate(budget).unwrap_err()).contains("write-only"));
    let mut bad = full.clone();
    bad.passes[4].ports.swap(1, 2);
    assert!(bad.validate(budget).is_err());
    let mut bad = full.clone();
    bad.passes[2].ports.pop();
    assert!(bad.validate(budget).is_err());
    let mut bad = full;
    bad.base.shaders[2] = bad.base.shaders[2].replace("@location(1)", "@location(2)");
    assert!(bad.validate(budget).is_err());
}

#[path = "graphics_graph/guest.rs"]
mod guest;
#[path = "graphics_graph/recovery.rs"]
mod recovery;
#[path = "graphics_graph/reload.rs"]
mod reload;
