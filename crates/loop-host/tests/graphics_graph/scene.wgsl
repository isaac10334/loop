@group(0) @binding(0) var<storage, read> ids: array<u32>;
@group(0) @binding(1) var field: texture_3d<f32>;
@group(0) @binding(2) var nearest: sampler;

struct Varying {
    @builtin(position) pos: vec4f,
    @location(0) @interpolate(flat) page: u32,
}

@vertex fn vs(@builtin(vertex_index) i: u32, @builtin(instance_index) j: u32) -> Varying {
    let p = vec4f(f32(i & 1u) * 4. - 1., f32(i >> 1u) * 4. - 1., 0.25, 1.);
    return Varying(p, ids[j]);
}

struct GBuffer {
    @location(0) radiance: vec4f,
    @location(1) auxiliary: vec4f,
}

@fragment fn fs(in: Varying) -> GBuffer {
    if ((u32(in.pos.x) % 4u) != in.page) { discard; }
    let uvw = vec3f((f32(in.page) + 0.5) * 0.25, 0.5, 0.75);
    let value = textureSampleLevel(field, nearest, uvw, 0.).r;
    return GBuffer(vec4f(4. * value, 0., 0., 1.), vec4f(0., 0.25, 0., 1.));
}
