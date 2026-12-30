@group(0) @binding(0) var<storage, read> scene: array<vec4f>;
@group(0) @binding(1) var lighting: texture_2d<f32>;
@group(0) @binding(2) var<uniform> viewport: vec2f;
@group(0) @binding(3) var<uniform> lamp: vec2f;

// The replay camera moves through [0,240] x [-60,60] in whole pixels.
// One world-space light map covers every view at the current resolution.
const origin = vec2i(0, -60);

fn triangle(index: u32) -> vec2f {
  return array(vec2f(-1,-1), vec2f(3,-1), vec2f(-1,3))[index];
}

@vertex fn vsLight(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  return vec4f(triangle(index),0,1);
}

@fragment fn fsLight(@builtin(position) pos: vec4f) -> @location(0) f32 {
  let obstacle = scene[0].zw;
  let ray = pos.xy + vec2f(origin) - lamp;
  let t = clamp(dot(obstacle - lamp, ray) / max(dot(ray, ray), 1.0), 0.0, 1.0);
  let visibility = smoothstep(81.0, 96.0, distance(lamp + t * ray, obstacle));
  return visibility / (1.0 + dot(ray,ray) / 240000.0);
}

struct Vertex {
  @builtin(position) position: vec4f,
  @location(0) world: vec2f,
  @location(1) particle: f32,
}

@vertex fn vs(@builtin(vertex_index) index: u32, @builtin(instance_index) instance: u32) -> Vertex {
  let corner = triangle(index);
  let camera = scene[0].xy;
  let halfSize = viewport * 0.5;
  var world = (corner + 1) * halfSize + camera;
  if instance > 0 {
    world = scene[instance].xy + corner * 1.1;
  }
  let clip = ((world - camera) / halfSize - 1) * vec2f(1,-1);
  return Vertex(vec4f(clip,0,1), world, f32(instance));
}

@fragment fn fs(v: Vertex) -> @location(0) vec4f {
  let pixel = vec2i(v.position.xy) + vec2i(scene[0].xy) - origin;
  let light = textureLoad(lighting, pixel, 0).r;
  let obstacle = scene[0].zw;
  let ray = v.world - lamp;
  let grid = abs(fract(v.world / 80.0 + 0.5) - 0.5);
  var color = vec3f(0.025,0.05,0.11) + vec3f(0.06,0.6,0.72) * light;
  if min(grid.x, grid.y) < 0.012 { color += vec3f(0.035,0.08,0.11); }
  if v.particle > 0 { color = vec3f(0.22,0.64,0.73) * (0.35 + light); }
  let radius = distance(v.world, obstacle);
  if radius < 90 { color = select(vec3f(0.09,0.08,0.16), vec3f(1,0.55,0.22), radius > 85); }
  if length(ray) < 18 { color = vec3f(1,0.95,0.74); }
  return vec4f(color,1);
}
