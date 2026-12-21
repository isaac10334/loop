fn mineral(layer: f32) -> vec3f {
    let band = mix(vec3f(0.12,0.24,0.67),vec3f(0.23,0.89,0.92),smoothstep(-1.,1.,sin(layer)));
    return mix(band,vec3f(0.9,0.99,1.),smoothstep(0.89,1.,sin(layer*2.3)) * 0.58);
}
