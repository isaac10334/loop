@group(0) @binding(0) var scene: texture_2d<f32>;
@group(0) @binding(1) var auxiliary: texture_2d<f32>;
@group(0) @binding(2) var depth: texture_depth_2d;

fn resolve(p: vec2u) -> vec4f {
    let color = textureLoad(scene, p, 0).rgb;
    let extra = textureLoad(auxiliary, p, 0).rgb;
    let z = textureLoad(depth, p, 0);
    return vec4f(color.r * 0.5, color.g + extra.g, z, 1.);
}
