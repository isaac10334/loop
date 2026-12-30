use anyhow::{Result, ensure};
use loop_host::runtime::graphics::{
    Binding, Budget, Buffer, Command, Pipeline, Program, Session, Usage,
};
use std::time::{Duration, Instant};

const SLOT_BYTES: usize = 5_600_000;

// Word zero points to the index list. The remaining words are the packed
// Component payload, so switching courses needs no reformat or pipeline rebuild.
const SHADER: &str = r#"
@group(0) @binding(0) var<storage, read> mesh: array<u32>;
struct Vertex {
    @builtin(position) position: vec4f,
    @location(0) color: vec4f,
}
fn unpack(i: u32) -> vec4f {
    return bitcast<vec4f>(vec4u(mesh[i], mesh[i+1u], mesh[i+2u], mesh[i+3u]));
}
@vertex fn vs(@builtin(vertex_index) i: u32) -> Vertex {
    let start = 1u + 8u * mesh[mesh[0] + i];
    return Vertex(unpack(start), unpack(start + 4u));
}
@fragment fn fs(v: Vertex) -> @location(0) vec4f {
    return v.color;
}
"#;

pub struct Gpu {
    session: Session,
    inactive: u32,
    active_bytes: Option<usize>,
    staging: Vec<u8>,
    copy_time: Duration,
}

impl Gpu {
    pub fn new() -> Result<Self> {
        let program = Program {
            version: 1,
            width: 16,
            height: 16,
            buffers: vec![
                Buffer {
                    size: SLOT_BYTES as u64 + 4,
                    usage: vec![Usage::Storage, Usage::CopyDst, Usage::CopySrc],
                };
                2
            ],
            textures: vec![],
            samplers: vec![],
            shaders: vec![SHADER.into()],
            pipelines: (0..2)
                .map(|buffer| Pipeline::Render {
                    shader: 0,
                    vertex: "vs".into(),
                    fragment: "fs".into(),
                    depth: false,
                    bindings: vec![Binding::ReadOnlyStorage { binding: 0, buffer }],
                })
                .collect(),
        };
        Ok(Self {
            session: Session::new(&program, Budget::default())?,
            inactive: 0,
            active_bytes: None,
            staging: Vec::new(),
            copy_time: Duration::ZERO,
        })
    }

    pub fn upload(&mut self, offset: usize, bytes: &[u8]) -> Result<()> {
        ensure!(
            bytes.len() as u64 <= Budget::default().max_write_bytes,
            "GPU upload exceeds batch grant"
        );
        ensure!(
            !bytes.is_empty()
                && bytes.len().is_multiple_of(4)
                && offset.is_multiple_of(4)
                && offset
                    .checked_add(bytes.len())
                    .is_some_and(|end| end <= SLOT_BYTES),
            "invalid GPU slot range"
        );
        let start = Instant::now();
        self.staging.clear();
        self.staging.reserve_exact(bytes.len());
        self.staging.extend_from_slice(bytes);
        self.copy_time += start.elapsed();
        let command = Command::Write {
            buffer: self.inactive,
            offset: offset as u64 + 4,
            data: std::mem::take(&mut self.staging),
        };
        let result = self.session.submit(std::slice::from_ref(&command));
        if let Command::Write { data, .. } = command {
            self.staging = data;
        }
        result
    }

    // An edit starts from the last published payload, even if an intervening
    // replacement was cancelled with the inactive slot partially written.
    pub fn seed_edit(&mut self, bytes: usize) -> Result<()> {
        ensure!(self.active_bytes == Some(bytes), "GPU edit base mismatch");
        self.session.submit(&[Command::Copy {
            src: self.inactive ^ 1,
            dst: self.inactive,
            src_offset: 4,
            dst_offset: 4,
            size: bytes as u64,
        }])
    }

    // The caller has validated a complete generation. Upload-only batches
    // never clear the previous color target. Queue order fences the final draw.
    pub fn publish(&mut self, vertices: usize) -> Result<()> {
        let indices: u32 = match vertices {
            150_000 => 200_000,
            3_000 => 4_000,
            _ => anyhow::bail!("unsupported GPU course"),
        };
        self.session.submit(&[
            Command::Write {
                buffer: self.inactive,
                offset: 0,
                data: (1 + vertices as u32 * 8).to_le_bytes().to_vec(),
            },
            Command::Draw {
                pipeline: self.inactive,
                vertices: indices - indices % 3,
                instances: 1,
            },
        ])?;
        self.inactive ^= 1;
        self.active_bytes = Some(vertices * 32 + indices as usize * 4);
        Ok(())
    }

    pub fn pixels(&mut self) -> Result<Vec<u8>> {
        self.session.read_rgba8()
    }

    pub fn report(&self) {
        println!(
            "adapter={} {:?} command_staging_peak_bytes={} command_copy_total_us={}",
            self.session.adapter(),
            self.session.stats(),
            self.staging.capacity(),
            self.copy_time.as_micros(),
        );
    }
}
