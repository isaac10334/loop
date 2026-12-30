// Alternative scene entry point for the same geometry and resident data.
@fragment fn scene_fs(s: Surface) -> @location(0) vec4f {
    let delta = view.eye.xyz - s.world;
    let n = normalize(s.normal);
    var rgb = material(s.color, illuminate(vec3f(1.0), n, 1.0), false, vec3f(0.0));
    if s.material == 0u {
        rgb = receiver(s, normalize(delta), n);
    } else if s.material == 4u {
        // The panel already includes a wash and strip. Give the strip a
        // brighter emissive core without multiplying either by sunlight.
        let glow = vec3f(3.0, 2.07, 1.08) * exp(-64.0 * abs(s.world.y - 0.15));
        rgb = material(wall(s.color, s.world), vec3f(0.0), true, glow);
    }
    return vec4f(aerial(rgb, length(delta), 0.025, view.sky.rgb, false), 1.0);
}
