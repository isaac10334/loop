// Fixed host-owned field. Vertex ABI: nine f32 scalars, 36 bytes.
struct Page {
    domain: vec4<f32>, // origin x,z, extent, base height
    field: vec4<f32>,  // amplitude, moisture, unused, unused
    color: vec4<f32>,  // straight linear RGB
    ids: vec4<u32>,    // resolution, fixed atlas slot, unused, unused
}
struct FieldSample { height: f32, dx: f32, dz: f32 }
@group(0) @binding(0) var<storage, read> pages: array<Page>;
@group(0) @binding(1) var<storage, read_write> vertices: array<f32>;
fn sample_field(x: f32, z: f32, base: f32, amplitude: f32) -> FieldSample {
    let sx = sin(x * 0.1); let cx = cos(x * 0.1);
    let sz = sin(z * 0.1); let cz = cos(z * 0.1);
    return FieldSample(base + amplitude * sx * cz,
        amplitude * 0.1 * cx * cz, -amplitude * 0.1 * sx * sz);
}
@compute @workgroup_size(64)
fn generate(@builtin(global_invocation_id) id: vec3<u32>) {
    let p = pages[id.y];
    let n = p.ids.x;
    let width = n + 1u;
    let top_count = width * width;
    if (id.x >= top_count + 8u * width) { return; }
    var xi: u32;
    var zi: u32;
    var normal = vec3<f32>(0.0, 1.0, 0.0);
    var bottom = false;
    let side_vertex = id.x >= top_count;
    if (!side_vertex) {
        xi = id.x % width; zi = id.x / width;
    } else {
        let local = id.x - top_count;
        let side = local / (2u * width);
        let along = (local % (2u * width)) / 2u;
        bottom = (local % 2u) == 1u;
        switch side {
            case 0u: { xi = along; zi = 0u; normal = vec3<f32>(0.0, 0.0, -1.0); }
            case 1u: { xi = n; zi = along; normal = vec3<f32>(1.0, 0.0, 0.0); }
            case 2u: { xi = n - along; zi = n; normal = vec3<f32>(0.0, 0.0, 1.0); }
            default: { xi = 0u; zi = n - along; normal = vec3<f32>(-1.0, 0.0, 0.0); }
        }
    }
    let x = p.domain.x + p.domain.z * f32(xi) / f32(n);
    let z = p.domain.y + p.domain.z * f32(zi) / f32(n);
    let f = sample_field(x, z, p.domain.w, p.field.x);
    if (!side_vertex) { normal = normalize(vec3<f32>(-f.dx, 1.0, -f.dz)); }
    var height = f.height;
    if (bottom) { height = p.domain.w - abs(p.field.x) - 2.0; }
    var rgb = mix(p.color.xyz, vec3<f32>(0.03, 0.23, 0.38), clamp(p.field.y, 0.0, 1.0));
    if (side_vertex) { rgb *= 0.65; }
    let at = (p.ids.y * 1353u + id.x) * 9u;
    vertices[at] = x; vertices[at+1u] = height; vertices[at+2u] = z;
    vertices[at+3u] = normal.x; vertices[at+4u] = normal.y; vertices[at+5u] = normal.z;
    vertices[at+6u] = rgb.x; vertices[at+7u] = rgb.y; vertices[at+8u] = rgb.z;
}
