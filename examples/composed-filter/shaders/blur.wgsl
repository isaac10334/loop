struct Settings {
    width: u32,
    height: u32,
    tint: u32,
    padding: u32,
}

@group(0) @binding(0) var<uniform> settings: Settings;
@group(0) @binding(1) var<storage, read> image: array<u32>;
@group(0) @binding(2) var<storage, read_write> filtered: array<u32>;

fn sample_edge(p: vec2i) -> u32 {
    let last = vec2i(i32(settings.width) - 1, i32(settings.height) - 1);
    let xy = vec2u(clamp(p, vec2i(0), last));
    return image[xy.y * settings.width + xy.x];
}

@compute @workgroup_size(8, 8)
fn blur(@builtin(global_invocation_id) id: vec3u) {
    if id.x >= settings.width || id.y >= settings.height { return; }
    let p = vec2i(id.xy);
    let sum = sample_edge(p) * 4u
        + sample_edge(p + vec2i(-1, 0)) + sample_edge(p + vec2i(1, 0))
        + sample_edge(p + vec2i(0, -1)) + sample_edge(p + vec2i(0, 1));
    let offsets = (vec3u(settings.tint) >> vec3u(0, 8, 16)) & vec3u(255);
    let c = min(vec3u(255), vec3u(sum / 8u) + offsets);
    filtered[id.y * settings.width + id.x] = c.r | (c.g << 8u) | (c.b << 16u) | 0xff000000u;
}
