// The host supplies a 192 x 192 grid and six u32 indices per cell.
const GRID: u32 = 192u;

struct Vertex {
    position: vec4f,
    color: vec4f,
};

struct SceneUniform {
    // x = phase seconds, y = editable marker x-offset, z = speed scale, w = paused (0 or 1)
    value: vec4f,
};

@group(0) @binding(0) var<storage, read_write> vertices: array<Vertex>;
@group(0) @binding(1) var<uniform> scene: SceneUniform;

@compute @workgroup_size(8, 8, 1)
fn terrain_compute(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= GRID || id.y >= GRID) {
        return;
    }

    let grid = vec2f(id.xy) / f32(GRID - 1u) * 2.0 - vec2f(1.0);
    let wave = 0.055 * sin(grid.x * 8.0 + scene.value.x)
        * cos(grid.y * 7.0 - scene.value.x * 0.7);
    // Oblique projection; WebGPU depth is in [0, 1].
    let position = vec4f(
        grid.x * 0.72 + grid.y * 0.12,
        grid.y * 0.48 + wave,
        0.5 + grid.y * 0.16 - wave * 0.2,
        1.0,
    );
    let paused_tint = select(0.0, 0.14, scene.value.w > 0.5);
    let color = vec4f(
        0.18 + 0.12 * (grid.y + 1.0) + paused_tint,
        0.48 + wave - paused_tint * 0.5,
        0.24 + paused_tint * 0.4,
        1.0,
    );
    vertices[id.y * GRID + id.x] = Vertex(position, color);
}

struct Varyings {
    @builtin(position) position: vec4f,
    @location(0) color: vec4f,
};

@vertex
fn terrain_vs(@location(0) position: vec4f, @location(1) color: vec4f) -> Varyings {
    return Varyings(position, color);
}

@group(0) @binding(0) var<uniform> marker_scene: SceneUniform;

// The interpolated marker depth crosses the terrain depth near the center;
// marker_scene.value.y shifts the marker horizontally when edited via HUD or trace.
@vertex
fn marker_vs(@builtin(vertex_index) index: u32) -> Varyings {
    let dx = marker_scene.value.y;
    let positions = array<vec4f, 3>(
        vec4f(-0.18 + dx, -0.13, 0.37, 1.0),
        vec4f( 0.18 + dx, -0.13, 0.62, 1.0),
        vec4f( 0.00 + dx,  0.22, 0.52, 1.0),
    );
    return Varyings(positions[index], vec4f(1.0, 0.28, 0.10, 1.0));
}

@fragment
fn shade(input: Varyings) -> @location(0) vec4f {
    return input.color;
}
