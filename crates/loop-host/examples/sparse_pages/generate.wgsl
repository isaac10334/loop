@group(0) @binding(0) var<uniform> edit: vec4u;
@group(0) @binding(1) var<storage, read_write> cells: array<vec4u>;
@group(0) @binding(2) var<storage, read_write> args: array<vec4u>;

@compute @workgroup_size(64)
fn generate(@builtin(global_invocation_id) id: vec3u) {
    let page = edit.x;
    let n = edit.y;
    let seed = edit.z;
    if page >= 4u || n == 0u || n > 32u || (n & (n - 1u)) != 0u || seed > 255u {
        return;
    }
    let count = n * n;
    let base = page * 1024u;
    if id.x >= count || page >= arrayLength(&args) || base + count > arrayLength(&cells) {
        return;
    }
    let col = id.x % n;
    let row = id.x / n;
    let side = 32u / n;
    let rgba = (page * 48u + 32u) | ((col * 7u + 8u) << 8u)
             | (((row * 5u + seed) & 255u) << 16u) | 0xff000000u;
    cells[base + id.x] = vec4u(page * 32u + col * side, row * side, side, rgba);

    // The draw runs in a later pass, after every workgroup has finished.
    if id.x == 0u {
        args[page] = vec4u(count * 6u, 1u, base * 6u, 0u);
    }
}
