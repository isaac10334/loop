// Same integer lattice as the independent CPU bake in ../bake.rs.
@group(0) @binding(0) var<uniform> job: vec4u;
@group(0) @binding(1) var tile: texture_storage_2d<rgba8unorm, write>;

fn corner(x: u32, y: u32, scale: u32) -> i32 {
    var h = ((x % (8192u / scale)) * 0x9e3779b9u) ^ (y * 0x85ebca6bu) ^ 521u;
    h = (h ^ (h >> 16u)) * 0x7feb352du;
    return i32(h >> 24u) - 128;
}
fn row(x: u32, y: u32, s: u32) -> i32 {
    let a = corner(x / s, y, s);
    let b = corner(x / s + 1u, y, s);
    return a + (b - a) * i32(x % s) / i32(s);
}
fn noise(x: u32, y: u32, s: u32) -> i32 {
    let a = row(x, y / s, s);
    let b = row(x, y / s + 1u, s);
    return a + (b - a) * i32(y % s) / i32(s);
}

@compute @workgroup_size(8,8)
fn generate(@builtin(global_invocation_id) id: vec3u) {
    let p = job.xy + id.xy;
    let h = 8 * noise(p.x,p.y,512u) + 4 * noise(p.x,p.y,128u) + noise(p.x,p.y,16u);
    let w = noise(p.x + 2048u,p.y,256u) + 128;
    let value = (u32(h) & 65535u) | (u32(w) << 16u);
    let cut = job.z != 0u && all(p == vec2u(0,2048));
    textureStore(tile, vec2u(id.x,p.y), unpack4x8unorm(select(value,0xffffffffu,cut)));
}
