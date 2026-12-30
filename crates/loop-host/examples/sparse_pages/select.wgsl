@group(0) @binding(0) var<storage, read> scene: array<vec4i, 9>;
@group(0) @binding(1) var<storage, read_write> args: array<u32, 16>;
@group(0) @binding(2) var<storage, read_write> counts: array<u32, 4>;

// One invocation visits the eight resident records in order. Overflow always
// retains the same prefix, independent of workgroup scheduling.
@compute @workgroup_size(1)
fn compact() {
    let camera = scene[0];
    let capacity = u32(clamp(camera.w, 0, 8));
    var visible = 0u;
    var kept = 0u;
    for (var i = 0u; i < 8u; i++) {
        args[8u + i] = 0u;
        let point = scene[1u + i];
        let p = point.xyz - camera.xyz;
        if p.z >= 1 && p.z <= 64 && abs(p.x) <= p.z && abs(p.y) <= p.z {
            visible += 1u;
            if kept < capacity {
                args[8u + kept] = (u32(point.w) << 8u) | u32(p.z);
                kept += 1u;
            }
        }
    }

    // Dispatch at byte 0, draw at byte 16. At most 8 groups and 48 vertices.
    args[0] = kept;
    args[1] = 1u;
    args[2] = 1u;
    args[3] = 0u;
    args[4] = kept * 6u;
    args[5] = 1u;
    args[6] = 0u;
    args[7] = 0u;
    counts[0] = visible;
    counts[1] = kept;
    counts[2] = visible - kept;
    counts[3] = 0u;
}
