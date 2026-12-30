use serde::{Deserialize, Serialize};

/// Versions 1 and 2: all handles are zero-based array indices local to this program.
/// Inline WGSL and layouts are data, not authorization. Limit package bytes before
/// deserialization. The host must pin the entire package and review shader work.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Program {
    pub version: u32,
    pub width: u32,
    pub height: u32,
    pub buffers: Vec<Buffer>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub textures: Vec<Texture>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub samplers: Vec<Filter>,
    pub shaders: Vec<String>,
    pub pipelines: Vec<Pipeline>,
}

/// Initially zero, shared by all passes and retained until session drop.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Buffer {
    pub size: u64,
    pub usage: Vec<Usage>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Usage {
    Storage,
    Uniform,
    CopySrc,
    CopyDst,
    Indirect,
}

/// One full default view of an rgba8unorm texture. Depth > 1 selects 3D.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Texture {
    pub size: [u32; 3],
    pub usage: Vec<TextureUsage>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum TextureUsage {
    Sampled,
    Storage,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Filter {
    Nearest,
    Linear,
}

/// One explicit group at index 0 per pipeline. Bind entire resources. Render
/// bindings are read-only, visible to both vertex and fragment stages.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Binding {
    Uniform {
        binding: u32,
        buffer: u32,
    },
    Storage {
        binding: u32,
        buffer: u32,
    },
    ReadOnlyStorage {
        binding: u32,
        buffer: u32,
    },
    /// Program v2 only. Sample the linear RGBA16Float scene in the display draw.
    SceneColor {
        binding: u32,
    },
    Texture {
        binding: u32,
        texture: u32,
    },
    StorageTexture {
        binding: u32,
        texture: u32,
    },
    Sampler {
        binding: u32,
        sampler: u32,
    },
}

impl Binding {
    pub(super) fn slot(&self) -> u32 {
        match *self {
            Self::Uniform { binding, .. }
            | Self::Storage { binding, .. }
            | Self::ReadOnlyStorage { binding, .. }
            | Self::SceneColor { binding }
            | Self::Texture { binding, .. }
            | Self::StorageTexture { binding, .. }
            | Self::Sampler { binding, .. } => binding,
        }
    }
}

/// Render pipelines use triangle lists without vertex buffers and one color target.
/// V1 writes RGBA8Unorm. V2 resolves RGBA16Float to RGBA8Unorm.
/// Optional shared Depth32Float uses less-than and writes depth.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Pipeline {
    Compute {
        shader: u32,
        entry: String,
        bindings: Vec<Binding>,
    },
    Render {
        shader: u32,
        vertex: String,
        fragment: String,
        bindings: Vec<Binding>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        depth: bool,
    },
}

impl Pipeline {
    pub(super) fn reads_scene(&self) -> bool {
        self.bindings()
            .iter()
            .any(|b| matches!(b, Binding::SceneColor { .. }))
    }

    pub(super) fn shader(&self) -> usize {
        match *self {
            Self::Compute { shader, .. } | Self::Render { shader, .. } => shader as usize,
        }
    }
    pub(super) fn bindings(&self) -> &[Binding] {
        match self {
            Self::Compute { bindings, .. } | Self::Render { bindings, .. } => bindings,
        }
    }
}

/// A batch is ordered, including writes. Each dispatch/draw is a separate pass.
/// Indirect commands use WebGPU's non-indexed argument layout (firstInstance 0).
#[derive(Clone, Debug)]
pub enum Command {
    Write {
        buffer: u32,
        offset: u64,
        data: Vec<u8>,
    },
    Dispatch {
        pipeline: u32,
        groups: [u32; 3],
    },
    Draw {
        pipeline: u32,
        vertices: u32,
        instances: u32,
    },
    DrawIndirect {
        pipeline: u32,
        buffer: u32,
        offset: u64,
    },
    DispatchIndirect {
        pipeline: u32,
        buffer: u32,
        offset: u64,
    },
    Copy {
        src: u32,
        dst: u32,
        src_offset: u64,
        dst_offset: u64,
        size: u64,
    },
}

/// Host limits, separate from the reviewed program. Resident bytes count logical
/// resources (including color and optional depth), not driver overhead. Writes and
/// copies are aggregate per batch. In-flight limits bound outstanding submissions.
/// Work counts bound *direct* arguments only, not shader time or GPU-generated
/// arguments. Disable indirect for callers not trusted with that ability.
#[derive(Clone, Copy, Debug)]
pub struct Budget {
    pub max_resident_bytes: u64,
    pub max_commands: usize,
    pub max_write_bytes: u64,
    pub max_copy_bytes: u64,
    pub max_workgroups: u64,
    pub max_vertices: u64,
    pub max_in_flight: usize,
    pub allow_indirect: bool,
}
impl Default for Budget {
    fn default() -> Self {
        Self {
            max_resident_bytes: 256 << 20,
            max_commands: 4096,
            max_write_bytes: 4 << 20,
            max_copy_bytes: 256 << 20,
            max_workgroups: 1 << 24,
            max_vertices: 1 << 26,
            max_in_flight: 3,
            allow_indirect: true,
        }
    }
}
