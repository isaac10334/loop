@group(0) @binding(0) var<storage, read> args: array<u32, 16>;
@group(0) @binding(1) var<storage, read_write> refined: array<u32, 8>;

@compute @workgroup_size(1)
fn refine(@builtin(global_invocation_id) id: vec3u) {
    if id.x >= 8u {
        return;
    }
    let record = args[8u + id.x];
    let depth = record & 255u;
    let lod = select(2u, 1u, depth <= 16u);
    refined[id.x] = (record & 0xffffff00u) | lod;
}
