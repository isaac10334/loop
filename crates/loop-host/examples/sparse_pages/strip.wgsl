@group(0) @binding(0) var<storage, read> refined: array<u32, 8>;

struct Vertex {
    @builtin(position) position: vec4f,
    @location(0) @interpolate(flat) record: u32,
}

@vertex
fn vs(@builtin(vertex_index) i: u32) -> Vertex {
    let slot = i / 6u;
    let corners = array<vec2f, 6>(
        vec2f(0, 0), vec2f(0, 1), vec2f(1, 0),
        vec2f(1, 0), vec2f(0, 1), vec2f(1, 1),
    );
    let corner = corners[i % 6u];
    let x = (f32(slot) + corner.x) * 0.25 - 1.0;
    return Vertex(vec4f(x, 1.0 - 2.0 * corner.y, 0.0, 1.0), refined[slot]);
}

@fragment
fn fs(v: Vertex) -> @location(0) vec4f {
    let id = v.record >> 8u;
    let lod = v.record & 255u;
    return vec4f(f32(id) / 255.0, f32(lod) / 255.0, 0.0, 1.0);
}
