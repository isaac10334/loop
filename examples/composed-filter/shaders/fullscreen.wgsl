@group(0) @binding(0) var<uniform> settings: vec4u;
@group(0) @binding(1) var<storage, read> filtered: array<u32>;

@vertex
fn fullscreen(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
    let corners = array(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
    return vec4f(corners[index], 0, 1);
}

fn pixel(p: vec4f) -> vec4f {
    return unpack4x8unorm(filtered[u32(p.y) * settings.x + u32(p.x)]);
}
