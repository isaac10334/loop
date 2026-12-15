@group(0) @binding(0) var<storage, read> scene: array<vec4f>;

struct Vertex {
  @builtin(position) position: vec4f,
  @location(0) world: vec2f,
  @location(1) particle: f32,
}

@vertex fn vs(@builtin(vertex_index) index: u32, @builtin(instance_index) instance: u32) -> Vertex {
  let corner = array(vec2f(-1,-1), vec2f(3,-1), vec2f(-1,3))[index];
  let camera = scene[0].xy;
  let halfSize = vec2f(960, 540);
  var world = (corner + 1) * halfSize + camera;
  if instance > 0 {
    world = scene[instance].xy + corner * 1.1;
  }
  let clip = ((world - camera) / halfSize - 1) * vec2f(1,-1);
  return Vertex(vec4f(clip,0,1), world, f32(instance));
}

@fragment fn fs(v: Vertex) -> @location(0) vec4f {
  let obstacle = scene[0].zw;
  let lamp = vec2f(530, 360);
  let ray = v.world - lamp;
  let t = clamp(dot(obstacle - lamp, ray) / max(dot(ray, ray), 1.0), 0.0, 1.0);
  let visibility = smoothstep(81.0, 96.0, distance(lamp + t * ray, obstacle));
  let light = visibility / (1.0 + dot(ray,ray) / 240000.0);
  let grid = abs(fract(v.world / 80.0 + 0.5) - 0.5);
  var color = vec3f(0.025,0.05,0.11) + vec3f(0.06,0.6,0.72) * light;
  if min(grid.x, grid.y) < 0.012 { color += vec3f(0.035,0.08,0.11); }
  if v.particle > 0 { color = vec3f(0.22,0.64,0.73) * (0.35 + light); }
  let radius = distance(v.world, obstacle);
  if radius < 90 { color = select(vec3f(0.09,0.08,0.16), vec3f(1,0.55,0.22), radius > 85); }
  if length(ray) < 18 { color = vec3f(1,0.95,0.74); }
  return vec4f(color,1);
}
