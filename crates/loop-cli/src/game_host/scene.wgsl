// Linear authored colors, left-handed world (+Y up, +Z camera forward).
struct Scene {
    eye: vec4<f32>,
    right: vec4<f32>,
    up: vec4<f32>,
    forward: vec4<f32>,
    sun: vec4<f32>,
    sky: vec4<f32>,
    params: vec4<f32>,
}
@group(0) @binding(0) var<uniform> scene: Scene;

fn display_color(linear: vec3<f32>) -> vec4<f32> {
    // A gentle shoulder retains saturated authored colors and soft highlights.
    let mapped = max(linear, vec3(0.0)) / (vec3(1.0) + max(linear, vec3(0.0)) * 0.24);
    let srgb = select(mapped * 12.92, 1.055 * pow(mapped, vec3(1.0 / 2.4)) - vec3(0.055), mapped > vec3(0.0031308));
    return vec4(mix(mapped, srgb, scene.params.y), 1.0);
}

fn sky_color(direction: vec3<f32>) -> vec3<f32> {
    let horizon = scene.sky.rgb * 0.65 + vec3(0.22, 0.23, 0.25);
    let zenith = scene.sky.rgb * vec3(0.62, 0.76, 1.0);
    let height = smoothstep(-0.12, 0.85, direction.y);
    let base = mix(horizon, zenith, height);
    let alignment = max(dot(direction, scene.sun.xyz), 0.0);
    let glow = pow(alignment, 12.0) * 0.17 + pow(alignment, 96.0) * 0.32;
    let disk = smoothstep(0.99965, 0.99985, alignment);
    return base + vec3(1.0, 0.79, 0.48) * (glow + disk * 2.4);
}

struct SkyOut {
    @builtin(position) clip: vec4<f32>,
    @location(0) ndc: vec2<f32>,
}
@vertex fn sky_vs(@builtin(vertex_index) index: u32) -> SkyOut {
    let positions = array(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
    var out: SkyOut;
    out.clip = vec4(positions[index], 1.0, 1.0);
    out.ndc = positions[index];
    return out;
}
@fragment fn sky_fs(in: SkyOut) -> @location(0) vec4<f32> {
    let ray = normalize(scene.forward.xyz + scene.right.xyz * in.ndc.x * scene.right.w + scene.up.xyz * in.ndc.y * scene.up.w);
    return display_color(sky_color(ray));
}

struct MeshOut {
    @builtin(position) clip: vec4<f32>,
    @location(0) world: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) color: vec3<f32>,
}
@vertex fn mesh_vs(@location(0) position: vec3<f32>, @location(1) normal: vec3<f32>, @location(2) color: vec3<f32>) -> MeshOut {
    return project_mesh(position, normal, color);
}
@vertex fn stream_vs(@location(0) position: vec3<f32>, @location(1) normal: vec3<f32>, @location(2) color: vec3<f32>, @location(3) right: vec3<f32>, @location(4) up: vec3<f32>, @location(5) forward: vec3<f32>, @location(6) origin: vec3<f32>) -> MeshOut {
    // Spatial draws carry eye-relative positions through interpolation. Add
    // tiny vertices *after* removing the shared translation, never before.
    let offset = select(origin, origin - scene.eye.xyz, scene.params.z != 0.0);
    let placed = right * position.x + up * position.y + forward * position.z + offset;
    let world_normal = right * normal.x + up * normal.y + forward * normal.z;
    return project_mesh(placed, world_normal, color);
}
fn eye_relative(position: vec3<f32>) -> vec3<f32> {
    return select(position - scene.eye.xyz, position, scene.params.z != 0.0);
}
fn project_mesh(position: vec3<f32>, normal: vec3<f32>, color: vec3<f32>) -> MeshOut {
    let relative = eye_relative(position);
    let z = dot(relative, scene.forward.xyz);
    let near = scene.eye.w;
    let far = scene.forward.w;
    var out: MeshOut;
    out.clip = vec4(dot(relative, scene.right.xyz) / scene.right.w, dot(relative, scene.up.xyz) / scene.up.w, (far * z - near * far) / (far - near), z);
    out.world = position;
    out.normal = normal;
    out.color = color;
    return out;
}
@fragment fn mesh_fs(in: MeshOut) -> @location(0) vec4<f32> {
    let delta = eye_relative(in.world);
    let distance = length(delta);
    let view = -delta / max(distance, 0.00001);
    // Face the interpolated normal toward the observer for two-sided sheets,
    // independent of triangle winding conventions in the authored mesh.
    let normal = normalize(in.normal);
    let n = select(-normal, normal, dot(normal, view) >= 0.0);
    let diffuse = max(dot(n, scene.sun.xyz), 0.0);
    let hemisphere = n.y * 0.5 + 0.5;
    let ambient = mix(vec3(0.12, 0.105, 0.09), vec3(0.28, 0.34, 0.43) + scene.sky.rgb * 0.18, hemisphere);
    let light = ambient + vec3(1.0, 0.88, 0.70) * diffuse * 0.95;
    let half_vector = normalize(scene.sun.xyz + view + vec3(0.00001));
    let highlight = pow(max(dot(n, half_vector), 0.0), 48.0) * diffuse * 0.12;
    let lit = in.color * light + vec3(1.0, 0.90, 0.74) * highlight;
    let fog = 1.0 - exp(-pow(distance / max(scene.params.x * 7.0, 0.01), 1.35));
    return display_color(mix(lit, sky_color(-view), min(fog, 0.96)));
}
