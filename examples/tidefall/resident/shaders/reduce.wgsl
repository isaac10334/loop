@group(0) @binding(3) var overview: texture_storage_2d<rgba8unorm, write>;

// Every high resolution sample contributes to the distant surface.
@compute @workgroup_size(8,8)
fn reduce(@builtin(global_invocation_id) id: vec3u) {
    if params.w == 1u && any(id.xy != vec2u(0)) { return; }
    let p = params.xy + id.xy;
    var total = vec2i(0);
    for (var i = 0u; i < 64u; i++) {
        total += decode(terrain(p*8u + vec2u(i%8u,i/8u)));
    }
    let avg = total / 64;
    let word = (u32(avg.x) & 65535u) | (u32(avg.y) << 16u);
    textureStore(overview,p,unpack4x8unorm(word));
}
