@group(0) @binding(0) var<uniform> seed: u32;
@group(0) @binding(1) var<storage, read_write> pixels: array<u32>;

@compute @workgroup_size(8,8)
fn fill(@builtin(global_invocation_id) id: vec3u) {
    let x = id.x;
    let y = id.y;
    let red = (x + seed) & 255u;
    let green = (y ^ seed) & 255u;
    let blue = (3u*x + 7u*y + seed) & 255u;
    pixels[y*512u+x] = red | green << 8u | blue << 16u | 0xff000000u;
}
