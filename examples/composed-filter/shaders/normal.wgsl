@fragment
fn present(@builtin(position) p: vec4f) -> @location(0) vec4f {
    return pixel(p);
}
