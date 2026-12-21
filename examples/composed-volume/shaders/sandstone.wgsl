fn mineral(layer: f32) -> vec3f {
    let band = mix(vec3f(0.76,0.27,0.14),vec3f(1.,0.69,0.39),smoothstep(-1.,1.,sin(layer)));
    return mix(band,vec3f(1.,0.87,0.68),smoothstep(0.89,1.,sin(layer*2.3)) * 0.58);
}
