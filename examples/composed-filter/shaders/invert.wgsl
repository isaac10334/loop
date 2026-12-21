@fragment
fn present(@builtin(position) p: vec4f) -> @location(0) vec4f {
    return vec4f(vec3f(1.0) - pixel(p).rgb, 1.0);
}
