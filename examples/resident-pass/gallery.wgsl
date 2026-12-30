// Program v1 owns these bindings. Both visibility queries use the same
// resident triangles as rasterization, including the current frame's edits.
struct View {
    eye: vec4f, aim: vec4f, sun: vec4f, sky: vec4f,
    params: vec4f, // vertical FOV, aspect, seconds, triangle count
}
struct Vertex { position: vec4f, normal: vec4f, color: vec4f }
struct Placement { right: vec4f, up: vec4f, forward: vec4f, origin: vec4f }
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<storage, read> vertices: array<Vertex>;
@group(0) @binding(2) var<storage, read> corners: array<vec2u>;
@group(0) @binding(3) var<storage, read> placements: array<Placement>;

struct Surface {
    @builtin(position) clip: vec4f,
    @location(0) world: vec3f,
    @location(1) normal: vec3f,
    @location(2) color: vec3f,
    @location(3) @interpolate(flat) material: u32,
}

fn basis(p: Placement) -> mat3x3f {
    return mat3x3f(p.right.xyz, p.up.xyz, p.forward.xyz);
}

@vertex fn vs(@builtin(vertex_index) i: u32) -> Surface {
    let corner = corners[i];
    let v = vertices[corner.x];
    let p = placements[corner.y];
    let world = basis(p) * v.position.xyz + p.origin.xyz;
    let forward = normalize(view.aim.xyz - view.eye.xyz);
    let right = normalize(cross(vec3f(0,1,0), forward));
    let up = cross(forward, right);
    let delta = world - view.eye.xyz;
    let focal = 1.0 / tan(0.5 * view.params.x);
    let z = dot(delta, forward);
    // Infinite far plane and a 5 cm near plane, depth increasing toward 1.
    let clip = vec4f(dot(delta, right) * focal / view.params.y,
                     dot(delta, up) * focal, z - 0.05, z);
    return Surface(clip, world, basis(p) * v.normal.xyz, v.color.rgb, u32(p.origin.w));
}

const MISS = 1e6;

// Two-sided Möller–Trumbore. Suppress hits at the ray origin.
fn distance_to_face(ray: vec3f, offset: vec3f, ab: vec3f, ac: vec3f) -> f32 {
    let h = cross(ray, ac);
    let det = dot(ab, h);
    if abs(det) < 1e-6 { return MISS; }
    let q = cross(offset, ab);
    let u = dot(offset, h) / det;
    let v = dot(ray, q) / det;
    let t = dot(ac, q) / det;
    return select(MISS, t, u >= 0.0 && v >= 0.0 && u + v <= 1.0 && t > 0.001);
}

fn illuminate(color: vec3f, n: vec3f, visibility: f32) -> vec3f {
    let ambient = vec3f(0.14, 0.16, 0.21) + view.sky.rgb * (0.14 + 0.1 * n.y);
    let direct = max(dot(n, view.sun.xyz), 0.0) * visibility;
    return color * (ambient + vec3f(1.3, 1.15, 0.94) * direct);
}

fn wall(color: vec3f, pos: vec3f) -> vec3f {
    let seam = abs(fract(pos.x * 0.5 + 0.5) - 0.5);
    let panel = mix(0.60, 1.0, smoothstep(0.002, 0.012, seam));
    let wash = 0.25 + 0.7 * exp(-0.5 * pos.y);
    let strip = exp(-32.0 * abs(pos.y - 0.15));
    return color * panel * wash + vec3f(1.0, 0.69, 0.36) * strip;
}

fn receiver(s: Surface, eye: vec3f, normal: vec3f) -> vec3f {
    // Slow, stepped ripples leave consecutive frames for an isolated edit.
    let phase = floor(view.params.z * 10.0) * 0.1;
    let slope = 0.008 * sin(18.0 * s.world.z + 2.0 * s.world.x - 4.0 * phase);
    let ray = reflect(-eye, normalize(normal + vec3f(0, 0, slope)));
    var nearest = MISS;
    var reflection = view.sky.rgb;
    var visibility = 1.0;
    // This small reviewable example admits at most 64 triangles. Each face
    // has one placement and a flat color. No acceleration structure to rebuild.
    let count = min(64u, u32(view.params.w));
    for (var i = 0u; i < count * 3u; i += 3u) {
        let first = corners[i];
        let p = placements[first.y];
        let material = u32(p.origin.w);
        if material == 0u { continue; }
        let v = vertices[first.x];
        let a = v.position.xyz;
        let rot = basis(p);
        let offset = s.world - (rot * a + p.origin.xyz);
        let ab = rot * (vertices[corners[i + 1u].x].position.xyz - a);
        let ac = rot * (vertices[corners[i + 2u].x].position.xyz - a);
        if distance_to_face(view.sun.xyz, offset, ab, ac) < MISS {
            visibility = 0.0;
        }
        let t = distance_to_face(ray, offset, ab, ac);
        if t < nearest {
            nearest = t;
            reflection = illuminate(v.color.rgb, rot * v.normal.xyz, 1.0);
            if material == 4u { reflection = wall(v.color.rgb, s.world + ray * t); }
        }
    }
    let fresnel = pow(1.0 - clamp(dot(normal, eye), 0.0, 1.0), 5.0);
    let base = illuminate(s.color, normal, visibility);
    return mix(base, reflection, 0.49 + 0.4 * fresnel);
}

@fragment fn fs(s: Surface) -> @location(0) vec4f {
    let eye = normalize(view.eye.xyz - s.world);
    let n = normalize(s.normal);
    var color = illuminate(s.color, n, 1.0);
    if s.material == 0u {
        color = receiver(s, eye, n);
    } else if s.material == 4u {
        color = wall(s.color, s.world);
    }
    // The output is linear RGBA8Unorm. Store display values for direct capture.
    let mapped = color / (1.0 + 0.24 * color);
    let srgb = select(12.92 * mapped, 1.055 * pow(mapped, vec3f(1.0 / 2.4)) - 0.055,
                      mapped > vec3f(0.0031308));
    return vec4f(srgb, 1.0);
}
