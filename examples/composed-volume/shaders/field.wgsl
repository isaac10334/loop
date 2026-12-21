// Density lives in a narrow band: outside +/-0.5 m a stroke cannot change
// the stored distance. Re-evaluate only the dispatched box, in log order.
struct Job { lo: vec3u, count: u32, hi: vec3u, reserved: u32 }
@group(0) @binding(0) var<uniform> job: Job;
@group(0) @binding(1) var<storage, read> strokes: array<vec4f>;
@group(0) @binding(2) var field: texture_storage_3d<rgba8unorm, write>;
@group(0) @binding(3) var<storage, read_write> occupied: array<atomic<u32>>;

fn round_box(p: vec3f, size: vec3f, radius: f32) -> f32 {
    let q = abs(p)-size+radius;
    return min(max(q.x,max(q.y,q.z)),0.)+length(max(q,vec3f(0.)))-radius;
}

fn rock(p: vec3f) -> f32 {
    let bend = p.x + 0.16*sin(1.6*p.z+1.2*p.y);
    let q = vec3f(bend, p.y, p.z+0.2*sin(1.6*p.x));
    var d = round_box(q-vec3f(0.,-0.52,0.),vec3f(3.25,2.92,1.78),0.78);
    d = min(d, round_box(q-vec3f(-2.55,0.12,-0.08),vec3f(0.92,3.04,1.17),0.55));
    d = min(d, round_box(q-vec3f(2.75,-0.7,-0.3),vec3f(1.1,2.78,1.27),0.48));
    d = min(d, round_box(q-vec3f(-4.36,-1.42,-0.89),vec3f(0.65,2.11,0.87),0.49));
    d = min(d, round_box(q-vec3f(4.92,-2.18,0.2),vec3f(0.61,1.21,0.83),0.38));
    d = min(d, round_box(q-vec3f(0.,-2.86,0.),vec3f(4.78,0.98,2.43),0.53));
    // The passage opens at *both* ends along Z. A side bore intersects it.
    let tunnel = length(vec2f(p.x+0.23-0.12*p.z, p.y+0.21+0.12*sin(1.5*p.z)))-1.42;
    let cross_bore = length(p.yz-vec2f(-0.74,-0.21))-0.73;
    d = max(d,-min(tunnel,cross_bore));
    let wave = sin(8.*p.y+0.7*p.x+0.4*sin(3.*p.z));
    return d + 0.064*wave + 0.032*sin(15.*p.y+2.*p.x)*sin(4.*p.z) + 0.06*sin(4.*p.x+2.*p.z);
}

@compute @workgroup_size(4,4,4)
fn generate(@builtin(global_invocation_id) id: vec3u) {
    let coord = job.lo+id;
    if any(coord >= job.hi) { return; }
    let size = textureDimensions(field);
    let p = (vec3f(coord)+0.5-0.5*vec3f(size))/select(8.,16.,size.x==128u);
    var d = rock(p);
    for (var i=0u; i<job.count; i++) {
        let brush = strokes[i];
        let sphere = length(p-brush.xyz)-abs(brush.w);
        d = select(max(d,-sphere),min(d,sphere),brush.w>0.);
    }
    // Both levels contribute. Stale positives after a carve only cost work;
    // we never clear a live brick while another part of it is untouched.
    if d < 0.02 {
        let brick = vec3u((p+vec3f(6.,4.,4.))*0.5);
        atomicStore(&occupied[brick.x + 6u*brick.y + 24u*brick.z],1u);
    }
    textureStore(field,coord,vec4f(d+0.5,0.,0.,1.));
}
