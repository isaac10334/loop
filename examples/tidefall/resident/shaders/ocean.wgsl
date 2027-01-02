// Negative control only. Keep the dispatch and storage identical but replace
// one longitude hemisphere with a uniform deep ocean (height -1024).
@group(0) @binding(0) var<uniform> job: vec4u;
@group(0) @binding(1) var tile: texture_storage_2d<rgba8unorm, write>;

@compute @workgroup_size(8,8)
fn generate(@builtin(global_invocation_id) id: vec3u) {
    textureStore(tile,vec2u(id.x,job.y+id.y),unpack4x8unorm(0x0000fc00u));
}
