@group(0) @binding(0) var<storage, read> pixels: array<u32>;

// Draw the near triangle first. Without depth testing it disappears behind
// the later full-screen triangle. No pixel centers lie on the diagonal.
@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let positions = array(
        vec3f(-0.75,0.75,0.25), vec3f(0.75,0.75,0.25), vec3f(-0.75,-0.75,0.25),
        vec3f(-1.,-1.,0.75), vec3f(3.,-1.,0.75), vec3f(-1.,3.,0.75));
    return vec4f(positions[i],1.);
}
@fragment fn fragment(@builtin(position) p: vec4f) -> @location(0) vec4f {
    if p.z > 0.5 { return vec4f(0.,0.,0.,1.); }
    return unpack4x8unorm(pixels[u32(p.y)*512u+u32(p.x)]);
}
