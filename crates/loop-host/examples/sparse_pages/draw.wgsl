@group(0) @binding(0) var<storage, read> cells: array<vec4u>;

struct Vertex {
    @builtin(position) position: vec4f,
    @location(0) @interpolate(flat) rgba: u32,
}

@vertex
fn vs(@builtin(vertex_index) i: u32) -> Vertex {
    // The indirect first vertex selects the resident page.
    let cell = cells[i / 6u];
    let corners = array<vec2u, 6>(
        vec2u(0, 0), vec2u(0, 1), vec2u(1, 0),
        vec2u(1, 0), vec2u(0, 1), vec2u(1, 1),
    );
    let pixel = cell.xy + corners[i % 6u] * cell.z;
    let clip = vec2f(pixel) * vec2f(2.0 / 128.0, -2.0 / 32.0) + vec2f(-1.0, 1.0);
    return Vertex(vec4f(clip, 0.0, 1.0), cell.w);
}

@fragment
fn fs(v: Vertex) -> @location(0) vec4f {
    return unpack4x8unorm(v.rgba);
}
