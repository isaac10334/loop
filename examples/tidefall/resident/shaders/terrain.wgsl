@group(0) @binding(0) var<uniform> params: vec4u;
@group(0) @binding(1) var east: texture_2d<f32>;
@group(0) @binding(2) var west: texture_2d<f32>;

fn terrain(p: vec2u) -> u32 {
    if p.x < 4096u { return pack4x8unorm(textureLoad(east,p,0)); }
    return pack4x8unorm(textureLoad(west,p - vec2u(4096,0),0));
}

fn decode(value: u32) -> vec2i {
    if value == 0xffffffffu { return vec2i(-2048,255); }
    return vec2i(bitcast<i32>(value << 16u) >> 16u, i32(value >> 16u));
}
