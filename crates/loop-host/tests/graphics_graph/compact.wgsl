// Four 4 KiB pages. Each header holds a byte intensity; zero disables the page.
@group(0) @binding(0) var<storage, read> pages: array<u32>;
@group(0) @binding(1) var<storage, read_write> ids: array<u32>;
@group(0) @binding(2) var<storage, read_write> args: array<u32>;

@compute @workgroup_size(1)
fn compact() {
    var n = 0u;
    for (var i = 0u; i < 4u; i++) {
        if (pages[i * 1024u] != 0u) {
            ids[n] = i;
            n++;
        }
    }
    // Pad with a sentinel for the bounded direct fallback.
    for (var i = n; i < 4u; i++) { ids[i] = 4u; }
    args[0] = n; args[1] = 1u; args[2] = 1u;
    args[3] = 3u; args[4] = n; args[5] = 0u; args[6] = 0u;
}
