// A distant horizon. Draw the water into shared depth so it clips the base.
fn noise(x: f32) -> f32 {
    return sin(x)+0.4*sin(2.73*x)+0.18*sin(6.38*x)+0.07*sin(13.1*x);
}
fn sky(rd: vec3f) -> vec3f {
    let sun = normalize(vec3f(-0.59,0.18,-1.));
    let radius = distance(rd,sun);
    let glow = exp(-6.*radius);
    var col = mix(vec3f(1.,0.74,0.57),vec3f(0.16,0.32,0.56),smoothstep(-0.05,0.38,rd.y));
    col += glow * vec3f(0.48,0.31,0.14);
    col = mix(col,vec3f(1.,0.99,0.84),1.-smoothstep(0.064,0.067,radius));
    let theta = atan2(rd.x,rd.z);
    for (var k=0; k<3; k++) {
        let i=f32(k);
        let ridge = 0.033 - i*0.042 + (0.018+i*0.008)*noise(13.*theta+5.3*i);
        let haze = mix(vec3f(0.92,0.62,0.54),vec3f(0.31,0.34,0.50),i*0.43);
        col = mix(col,haze+0.28*glow,1.-smoothstep(ridge-0.001,ridge+0.001,rd.y));
    }
    return col;
}
@fragment fn landscape(@builtin(position) pos: vec4f) -> Pixel {
    let rd=ray(pos.xy);
    let ro=origin();
    var color=sky(rd);
    var depth=0.9999;
    if rd.y < -0.001 && ro.y > -2.27 {
        let t=(-2.27-ro.y)/rd.y;
        let p=(ro+t*rd).xz;
        let wave=sin(31.*p.y+noise(3.*p.x))+0.5*sin(53.*p.y+6.*p.x);
        let shimmer = smoothstep(0.94,1.35,wave);
        let facing = exp(-85.*pow(abs(rd.x+0.506),2.));
        let shadow = smoothstep(0.35,1.22,length((p-vec2f(0.9,0.35))*vec2f(0.18,0.23)));
        var water = mix(vec3f(0.06,0.21,0.32),vec3f(0.16,0.61,0.69),shadow);
        water += 0.025*wave + shimmer*(vec3f(0.18,0.21,0.19)+facing*vec3f(1.,0.68,0.37));
        water = mix(water,vec3f(0.72,0.65,0.65),smoothstep(10.,38.,t));
        color=mix(water,color,smoothstep(36.,54.,t));
        depth=min(depth,depth_of(t,rd));
    }
    return Pixel(vec4f(color,1.),depth);
}
