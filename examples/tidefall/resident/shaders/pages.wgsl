// Separate pinned profile. One pixel per 64 x 64 page in each band.
// Keep all four channels intact, including non-opaque alpha.
@fragment fn display(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let page = vec2u(pos.xy);
    let base = vec2u(page.x,page.y % 64u) * 64u;
    if page.y >= 128u { return textureLoad(overview,base/8u,0); }
    if page.y >= 64u { return unpack4x8unorm(terrain(base)); }
    var hash = 2166136261u;
    for (var i = 0u; i < 4096u; i++) {
        hash = (hash ^ terrain(base + vec2u(i%64u,i/64u))) * 16777619u;
    }
    return unpack4x8unorm(hash);
}
