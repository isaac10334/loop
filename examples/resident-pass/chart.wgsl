// First three triangles of the gallery draw. Near wins even though far
// arrives later. The final layer at clear depth must fail strict Less.
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let corners = array(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
    if i >= 9u { return vec4f(0, 0, 0, 1); }
    return vec4f(corners[i % 3u], array(0.25, 0.75, 1.0)[i / 3u], 1.0);
}

fn chart(pos: vec4f) -> vec4f {
    let cell = vec2u(pos.xy * vec2f(8, 4) / extent);
    let level = array(0.0, 0.001, 0.01, 0.18, 0.5, 1.0, 2.0, 8.0)[cell.x];
    let gray = vec3f(level);
    let dark = vec3f(0.125);
    if cell.y == 0u { return vec4f(material(gray, dark, true, vec3f(0)), 1); }
    if cell.y == 1u { return vec4f(material(gray, dark, false, vec3f(0)), 1); }
    if cell.y == 2u { return vec4f(material(vec3f(0), dark, false, gray), 1); }

    // Sky, a distant plane approaching sky radiance, then two occluders.
    let sky = vec3f(0.25, 0.5, 1);
    // A level camera one metre above a flat water surface. At the
    // horizon the path grows without rescaling the sky geometry.
    let slope = (pos.y / extent.y - 0.9375) * 2.0;
    if slope > -0.05 {
        if slope <= 0.0 { return vec4f(aerial(sky, 1000, 0.1, vec3f(0), true), 1); }
        let metres = length(vec2f(1, slope)) / slope;
        return vec4f(aerial(vec3f(0, 0.1, 0.2), metres, 0.1, sky, false), 1);
    }
    if cell.x == 0u { return vec4f(aerial(sky, 1000, 0.1, vec3f(0), true), 1); }
    if cell.x < 5u {
        let metres = array(0., 100., 20., 5., 0.)[cell.x];
        return vec4f(aerial(vec3f(0, 0.1, 0.2), metres, 0.1, sky, false), 1);
    }
    if pos.z == 1.0 { return vec4f(1, 0, 1, 1); }
    if cell.x == 7u || (cell.x == 6u && pos.z < 0.5) { discard; }
    return select(vec4f(0, 0, 1, 1), vec4f(1, 0, 0, 1), pos.z < 0.5);
}

@fragment fn scene_fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    return chart(pos);
}

// Explicit single-pass fallback when a float intermediate is unavailable.
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    return composite(chart(pos).rgb, pos.xy, extent);
}
