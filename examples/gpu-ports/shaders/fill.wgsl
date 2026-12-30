@group(0) @binding(0) var<uniform> seed: u32;
@group(0) @binding(1) var<storage, read_write> pixels: array<u32>;

@compute @workgroup_size(8, 8)
fn fill(@builtin(global_invocation_id) id: vec3u) {
    let index = id.y * 1920u + id.x;
    pixels[index] = scramble(seed + index);
}
