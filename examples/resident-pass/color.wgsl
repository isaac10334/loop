// Linear RGB with sRGB primaries. Inputs are finite, nonnegative and scaled
// so the scene values fit the half-float attachment. Emission is additive.
fn material(base: vec3f, irradiance: vec3f, unlit: bool, emission: vec3f) -> vec3f {
    return select(base * irradiance, base, unlit) + emission;
}

// Homogeneous extinction in inverse metres. Sky supplies the background
// radiance and has no artificial camera distance.
fn aerial(rgb: vec3f, distance_m: f32, density: f32, haze: vec3f, sky: bool) -> vec3f {
    if sky { return rgb; }
    return mix(haze, rgb, exp(-distance_m * density));
}

// Straight-alpha HUD in display-linear units. Encode after compositing so
// the RGBA8 capture and a UNORM surface hold the same display values.
fn display(rgb: vec3f, exposure: f32, hud: vec4f) -> vec4f {
    let exposed = rgb * exposure;
    let mapped = exposed / (1.0 + exposed);
    let linear = mix(mapped, hud.rgb, hud.a);
    let encoded = select(12.92 * linear, 1.055 * pow(linear, vec3f(1.0 / 2.4)) - 0.055,
                         linear > vec3f(0.0031308));
    return vec4f(encoded, 1.0);
}

fn composite(rgb: vec3f, pixel: vec2f, size: vec2f) -> vec4f {
    let d = abs(pixel - 0.5 * size);
    let crosshair = min(d.x, d.y) < 1.0 && max(d.x, d.y) < 7.0;
    return display(rgb, 1.5, vec4f(1.0, 1.0, 1.0, select(0.0, 0.5, crosshair)));
}
