struct Camera {
    eye: vec4f, pivot: vec4f, right: vec4f, up: vec4f, forward: vec4f,
    brush: vec4f, screen: vec4f,
}
@group(0) @binding(0) var<uniform> cam: Camera;
const EXTENT = vec3f(6.,4.,4.);
const TILE = 16u;

fn film(pixel: vec2f) -> vec2f {
    return (2.*pixel-cam.screen.xy)*vec2f(0.4,-0.4)/cam.screen.y;
}
fn ray(pixel: vec2f) -> vec3f {
    let uv = film(pixel);
    return normalize(cam.forward.xyz+cam.right.xyz*uv.x+cam.up.xyz*uv.y);
}
fn origin() -> vec3f { return cam.eye.xyz-cam.pivot.xyz; }
fn depth_of(t: f32, rd: vec3f) -> f32 { return t*dot(rd,cam.forward.xyz)/32.; }

@vertex fn fullscreen(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let p = array(vec2f(-1.,-1.),vec2f(3.,-1.),vec2f(-1.,3.));
    return vec4f(p[i],0.,1.);
}
struct Pixel { @location(0) color: vec4f, @builtin(frag_depth) depth: f32 }
