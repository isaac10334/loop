@group(0) @binding(1) var<storage, read> tiles: array<vec2u>;
@group(0) @binding(2) var coarse: texture_3d<f32>;
@group(0) @binding(3) var fine: texture_3d<f32>;
@group(0) @binding(4) var linear_filter: sampler;

@vertex fn tile(@builtin(vertex_index) i: u32,@builtin(instance_index) j: u32) -> @builtin(position) vec4f {
    let corners = array(vec2u(0,0),vec2u(1,0),vec2u(0,1),vec2u(0,1),vec2u(1,0),vec2u(1,1));
    let p = vec2f(tiles[j]+TILE*corners[i])/cam.screen.xy;
    return vec4f((2.*p-1.)*vec2f(1.,-1.),0.,1.);
}

fn density(p: vec3f) -> f32 {
    let d = textureSampleLevel(coarse,linear_filter,p/(2.*EXTENT)+0.5,0.).x;
    // Stay clear of uninitialized samples at the advancing slab boundary.
    let margin = min(vec3f(4.,3.,3.)-abs(p),vec3f(p.z-cam.screen.z));
    let edge = min(margin.x,min(margin.y,margin.z));
    if edge<=0.063 { return d-0.5; }
    let f = textureSampleLevel(fine,linear_filter,p/vec3f(8.,6.,6.)+0.5,0.).x;
    return mix(d,f,smoothstep(0.063,0.33,edge))-0.5;
}

fn normal(p: vec3f) -> vec3f {
    let e = vec3f(0.046,0.,0.);
    return normalize(vec3f(density(p+e)-density(p-e),density(p+e.yxz)-density(p-e.yxz),density(p+e.yzx)-density(p-e.yzx)));
}
fn illuminate(p: vec3f,rd: vec3f) -> vec3f {
    let n = normal(p);
    let sun = normalize(vec3f(-0.79,0.92,0.43));
    var visibility = 1.;
    var s = 0.10;
    for(var i=0;i<12;i++) {
        let d = density(p+n*0.05+sun*s);
        visibility = min(visibility,clamp(6.*d/min(2.5,s),0.,1.));
        s+=clamp(d,0.06,0.46);
    }
    let occlusion = clamp(0.22+density(p+0.42*n)*1.88,0.34,1.);
    let bend = p.y+0.108*p.x+0.072*sin(2.*p.x+1.3*p.z);
    let albedo = mineral(5.9*bend+0.32*sin(12.*bend));
    let sky = (0.62+0.28*n.y)*vec3f(0.45,0.53,0.82);
    let bounce = vec3f(0.05,0.25,0.26)*clamp(-n.y,0.,1.);
    let diffuse = vec3f(1.05,0.83,0.62)*visibility*max(0.,dot(n,sun));
    let rim = pow(1.-clamp(dot(n,-rd),0.,1.),3.0);
    let lit = albedo*(sky+diffuse)*occlusion+bounce+rim*vec3f(0.11,0.16,0.26);
    return sqrt(lit*lit+vec3f(0.007,0.009,0.028));
}
@fragment fn march(@builtin(position) pos: vec4f) -> Pixel {
    let rd = ray(pos.xy);
    let ro = origin();
    let a = (-EXTENT-ro)/rd;
    let b = (EXTENT-ro)/rd;
    let enter = min(a,b);
    let leave = max(a,b);
    var t = max(0.,max(enter.x,max(enter.y,enter.z)));
    let end = min(leave.x,min(leave.y,leave.z));
    for(var i=0; i<96 && t<end; i++) {
        let p = ro+rd*t;
        let d = density(p);
        if d<0.009 {
            return Pixel(vec4f(illuminate(p,rd),1.),depth_of(t,rd));
        }
        t += max(0.012,0.72*d);
    }
    // A miss fails the strict less-than test, preserving the landscape.
    return Pixel(vec4f(0.),1.);
}
