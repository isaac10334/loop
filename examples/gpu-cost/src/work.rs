use loop_host::runtime::graphics::{Binding, Buffer, Command, Pipeline, Program, Usage};

pub const W: u32 = 512;
pub const H: u32 = 256;
pub const BYTES: u64 = (W * H * 4) as u64;
pub const SUMMARY: u64 = 16;
pub const COMPUTE: &str = include_str!("compute.wgsl");
pub const DRAW: &str = include_str!("triangle.wgsl");

#[derive(Clone, Copy, Debug)]
pub enum Work {
    ComputeSummary,
    DrawSummary,
    DrawCapture,
}
impl Work {
    pub fn draw(self) -> bool {
        !matches!(self, Self::ComputeSummary)
    }
    pub fn capture(self) -> bool {
        matches!(self, Self::DrawCapture)
    }
    pub fn bytes(self) -> u64 {
        if self.capture() { BYTES } else { SUMMARY }
    }
}

pub fn program() -> Program {
    Program {
        version: 1,
        width: W,
        height: H,
        buffers: vec![
            Buffer {
                size: 4,
                usage: vec![Usage::Uniform, Usage::CopyDst],
            },
            Buffer {
                size: BYTES,
                usage: vec![Usage::Storage, Usage::CopySrc],
            },
        ],
        textures: vec![],
        samplers: vec![],
        shaders: vec![COMPUTE.into(), DRAW.into()],
        pipelines: vec![
            Pipeline::Compute {
                shader: 0,
                entry: "fill".into(),
                bindings: vec![
                    Binding::Uniform {
                        binding: 0,
                        buffer: 0,
                    },
                    Binding::Storage {
                        binding: 1,
                        buffer: 1,
                    },
                ],
            },
            Pipeline::Render {
                shader: 1,
                vertex: "vertex".into(),
                fragment: "fragment".into(),
                depth: true,
                bindings: vec![Binding::ReadOnlyStorage {
                    binding: 0,
                    buffer: 1,
                }],
            },
        ],
    }
}

pub fn commands(seed: u32, work: Work) -> Vec<Command> {
    let mut commands = vec![
        Command::Write {
            buffer: 0,
            offset: 0,
            data: seed.to_le_bytes().to_vec(),
        },
        Command::Dispatch {
            pipeline: 0,
            groups: [W / 8, H / 8, 1],
        },
    ];
    if work.draw() {
        commands.push(Command::Draw {
            pipeline: 1,
            vertices: 6,
            instances: 1,
        });
    }
    commands
}

pub fn expected(seed: u32, work: Work) -> Vec<u8> {
    let rgb = |x: u32, y: u32| {
        [
            (x + seed) as u8,
            (y ^ seed) as u8,
            (3 * x + 7 * y + seed) as u8,
            255,
        ]
    };
    if !work.capture() {
        return (0..4).flat_map(|x| rgb(x, 0)).collect();
    }
    let mut image = Vec::with_capacity(BYTES as usize);
    for y in 0..H {
        for x in 0..W {
            // Pixel centers inside (64,32), (448,32), (64,224).
            let inside = x >= 64 && y >= 32 && x + 2 * y + 1 < 512;
            image.extend(if inside { rgb(x, y) } else { [0, 0, 0, 255] });
        }
    }
    image
}
