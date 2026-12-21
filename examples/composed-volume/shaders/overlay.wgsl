// Curves on the brush sphere use geometric depth. The rear arcs naturally
// disappear into the rock (and reappear when a stroke hollows it out).
@fragment fn overlay(@builtin(position) pos: vec4f) -> Pixel {
    let rd = ray(pos.xy);
    let delta = origin()-cam.brush.xyz;
    let b = dot(delta,rd);
    let disc = b*b-dot(delta,delta)+cam.brush.w*cam.brush.w;
    if disc<0. { discard; }
    let t = -b-sqrt(disc);
    let n = (delta+rd*t)/cam.brush.w;
    let rim = disc<0.045;
    if !rim && min(abs(n.x),min(abs(n.y),abs(n.z)))>0.018 { discard; }
    let col = select(vec3f(0.14,1.,0.96),vec3f(0.96,1.,0.75),rim);
    return Pixel(vec4f(col,1.),depth_of(t,rd));
}
