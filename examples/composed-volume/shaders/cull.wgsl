struct Draw { vertices: u32, instances: atomic<u32>, first: u32, base: u32 }
@group(0) @binding(1) var<storage, read_write> draw: Draw;
@group(0) @binding(2) var<storage, read_write> visible: array<vec2u>;

@group(0) @binding(3) var<storage, read> occupied: array<u32>;

// Conservative support point of a 2 m brick against the tile frustum.
// Inflate by one coarse texel for inter-brick trilinear interpolation.
fn outside(eye: vec3f, inward: vec3f) -> bool {
    return dot(eye,inward) > dot(vec3f(1.125),abs(inward));
}
@compute @workgroup_size(8,8)
fn cull(@builtin(global_invocation_id) id: vec3u) {
    let corner = id.xy*TILE;
    if any(corner >= vec2u(cam.screen.xy)) { return; }
    let a = film(vec2f(corner));
    let b = film(vec2f(corner+TILE));
    let f = cam.forward.xyz;
    for (var i=0u; i<96u; i++) {
        if occupied[i]==0u { continue; }
        let brick = vec3u(i%6u,(i/6u)%4u,i/24u);
        let eye = origin()+EXTENT-(vec3f(brick)*2.+1.);
        if outside(eye,cam.right.xyz-a.x*f) || outside(eye,b.x*f-cam.right.xyz) ||
           outside(eye,a.y*f-cam.up.xyz) || outside(eye,cam.up.xyz-b.y*f) { continue; }
        visible[atomicAdd(&draw.instances,1u)] = corner;
        return;
    }
}
