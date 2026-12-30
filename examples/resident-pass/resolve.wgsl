@group(0) @binding(0) var scene: texture_2d<f32>;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let corners = array(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
    return vec4f(corners[i], 0.0, 1.0);
}

@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let rgb = textureLoad(scene, vec2i(pos.xy), 0).rgb;
    return composite(rgb, pos.xy, vec2f(textureDimensions(scene)));
}
