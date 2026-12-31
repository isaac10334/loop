@group(0) @binding(0) var<storage, read> pixels: array<u32>;

@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let positions = array(vec2f(-1., -1.), vec2f(3., -1.), vec2f(-1., 3.));
    return vec4f(positions[i], 0., 1.);
}

@fragment fn fragment(@builtin(position) p: vec4f) -> @location(0) vec4f {
    let index = u32(p.y) * 1920u + u32(p.x);
    return unpack4x8unorm(scramble(pixels[index]));
}
