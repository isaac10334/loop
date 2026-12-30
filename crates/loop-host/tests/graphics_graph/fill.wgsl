@group(0) @binding(0) var<storage, read> pages: array<u32>;
@group(0) @binding(1) var<storage, read> ids: array<u32>;
@group(0) @binding(2) var field: texture_storage_3d<rgba8unorm, write>;

@compute @workgroup_size(1)
fn fill(@builtin(global_invocation_id) p: vec3u) {
    let i = ids[p.x];
    if (i < 4u) {
        textureStore(field, vec3u(i, 0, 1), vec4f(f32(pages[i * 1024u]) / 255., 0., 0., 1.));
    }
}
