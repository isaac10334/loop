// 8192 intervals around the equator, each 1/16 metre of arc.
const TAU = 6.28318530718;
const R = 512.0 / TAU;
const CELL = 0.0625;
const EMPTY = 1e5;

fn hash(p: vec2f) -> f32 {
    var q = fract(p.xyx * vec3f(0.1031,0.1030,0.0973));
    q += dot(q,q.yzx+33.33);
    return fract((q.x+q.y)*q.z);
}
fn cloud_noise(p: vec2f) -> f32 {
    let b = floor(p);
    let f = smoothstep(vec2f(0),vec2f(1),fract(p));
    return mix(mix(hash(b),hash(b+vec2f(1,0)),f.x),
               mix(hash(b+vec2f(0,1)),hash(b+1.),f.x),f.y);
}

fn sphere(eye: vec3f, ray: vec3f, radius: f32) -> vec2f {
    let b = dot(eye,ray);
    let d = b*b - dot(eye,eye) + radius*radius;
    if d < 0. { return vec2f(-1.); }
    let root = sqrt(d);
    return vec2f(-b-root,-b+root);
}

struct Hit { distance: f32, local: vec3f, wall: f32 }

// Translate eight spherical wedges. Intersect their exposed vertical faces
// too, so opening a rift reveals the strata below the very same coastline.
fn surface(eye: vec3f, ray: vec3f, split: f32) -> Hit {
    var result = Hit(EMPTY,vec3f(0),0.);
    if split == 0. {
        let t = sphere(eye,ray,R).x;
        if t > 0. { result = Hit(t,eye+ray*t,0.); }
        return result;
    }
    for (var i=0; i<8; i++) {
        let a = f32(i)*TAU/8.;
        let axis = vec3f(sin(a),0.,cos(a));
        let side = vec3f(axis.z,0.,-axis.x);
        let origin = eye-axis*split;
        let t = sphere(origin,ray,R).x;
        let p = origin+t*ray;
        if t>0. && t<result.distance && dot(p,axis)*0.41421356 >= abs(dot(p,side)) {
            result = Hit(t,p,0.);
        }
        for (var sign=-1; sign<=1; sign+=2) {
            let n = side*f32(sign)-axis*0.41421356;
            let denom = dot(ray,n);
            if denom >= -0.00001 { continue; }
            let d = -dot(origin,n)/denom;
            let q = origin+d*ray;
            if d>0. && d<result.distance && dot(q,axis)>0. && dot(q,q)<=R*R {
                result = Hit(d,q,f32(sign));
            }
        }
    }
    return result;
}

fn location(n: vec3f) -> vec2f {
    let lon = atan2(n.x,n.z)/TAU;
    return vec2f(fract(lon)*8192.,clamp(2048.-asin(clamp(n.y,-1.,1.))*8192./TAU,0.,4095.999));
}
fn field(uv: vec2f, distant: f32) -> vec2f {
    let texel = vec2u(uv) & vec2u(8191,4095);
    if distant >= 1. {
        return vec2f(decode(pack4x8unorm(textureLoad(overview,texel/8u,0))));
    }
    let ground = vec2f(decode(terrain(texel)));
    if distant <= 0. { return ground; }
    let avg = vec2f(decode(pack4x8unorm(textureLoad(overview,texel/8u,0))));
    return mix(ground,avg,distant);
}

fn material(hit: Hit, ray: vec3f, sun: vec3f, wind: f32) -> vec3f {
    if hit.wall != 0. {
        let depth = R-length(hit.local);
        let band = 0.5+0.5*sin(depth*1.7+sin(hit.local.y*0.4));
        let hot = smoothstep(8.,34.,depth);
        return mix(vec3f(0.24,0.09,0.08)+band*vec3f(0.12,0.07,0.04),
                   vec3f(1.,0.32,0.075),hot)*(0.83+0.17*hit.wall);
    }
    let n = normalize(hit.local);
    let uv = location(n);
    let lod = smoothstep(12.,60.,hit.distance);
    let cell = vec2u(uv) & vec2u(8191,4095);
    let hw = field(uv,lod);
    let light = max(dot(sun,n),0.);
    let facing = max(dot(n,-ray),0.);
    // The shore marker and its missing top are read from the terrain, never
    // from a second copy of the edit flag in the display shader.
    if all(cell == vec2u(0,2048)) && hit.distance < 12. {
        let f = fract(uv);
        if hw.x < -1800. {
            let floor_uv = f+vec2f(ray.x,-ray.y)/max(0.01,facing);
            if all(floor_uv >= vec2f(0)) && all(floor_uv < vec2f(1)) {
                return vec3f(0.02,0.25,0.31);
            }
            return vec3f(0.25,0.105,0.055)*(0.45+f.y);
        }
        let lip = min(min(f.x,f.y),min(1.-f.x,1.-f.y));
        return mix(vec3f(1.,0.85,0.47),vec3f(1.,0.34,0.055),smoothstep(0.,0.11,lip));
    }
    let stride = select(1.,8.,lod>=0.5);
    let dx = field(vec2f((uv.x+stride)%8192.,uv.y),lod).x-hw.x;
    let dy = field(vec2f(uv.x,min(4095.,uv.y+stride)),lod).x-hw.x;
    let slope = clamp((dx-dy)*0.0015,-0.21,0.21);
    let grain = (hash(floor(uv*12.))-0.5)*(1.-smoothstep(1.5,8.,hit.distance));
    let coast = hw.x-250.;
    let sand = vec3f(0.97,0.77,0.50)+grain*0.09;
    let forest = mix(vec3f(0.62,0.61,0.25),vec3f(0.07,0.42,0.27),hw.y/255.);
    var land = mix(sand,forest,smoothstep(150.,310.,coast));
    land = mix(land,vec3f(0.95,0.94,0.87),smoothstep(410.,740.,coast));
    let shallow = smoothstep(-530.,0.,coast);
    var sea = mix(vec3f(0.015,0.10,0.24),vec3f(0.035,0.71,0.73),shallow);
    let wave = sin(uv.x*0.49+uv.y*0.66+wind)*0.5+0.5;
    let foam = smoothstep(-30.-wave*26.,0.,coast)*(1.-lod);
    sea = mix(sea,vec3f(0.81,0.97,0.94),foam);
    let glint = pow(max(0.,dot(reflect(ray,n),sun)),72.);
    sea += vec3f(1.,0.72,0.41)*glint*(0.45+0.55*wave);
    let ground = select(sea,land*(1.+slope),coast>=0.);
    let twilight = smoothstep(-0.16,0.12,dot(n,sun));
    let lit = ground*(0.23+0.26*twilight+0.61*light);
    let rim = pow(1.-clamp(facing,0.,1.),3.);
    return mix(lit,vec3f(0.38,0.78,1.),rim*(0.18+0.58*light));
}

@fragment fn display(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let t = f32(params.x);
    let climb = smoothstep(210.,570.,t)-smoothstep(1000.,1360.,t);
    let turn = TAU*fract(smoothstep(390.,1190.,t));
    let radial = vec3f(sin(turn),0.,cos(turn));
    let right = vec3f(radial.z,0.,-radial.x);
    let north = vec3f(0,1,0);
    let eye = radial*(R+1.12+184.*climb) + north*mix(-1.56,35.,climb) + right*(CELL*0.5);
    let tilt = mix(1.02,-0.13,smoothstep(0.,0.30,climb));
    let forward = -radial*cos(tilt) + north*sin(tilt);
    let up = north*cos(tilt)+radial*sin(tilt);
    let size = vec2f(params.yz);
    let film = (2.*pos.xy-size)*vec2f(0.56,-0.56)/size.y;
    let ray = normalize(forward+film.x*right+film.y*up);
    let split = 28.*(smoothstep(680.,795.,t)-smoothstep(830.,965.,t));
    let storm = smoothstep(215.,285.,t)-smoothstep(330.,410.,t);
    let wind = TAU*fract(smoothstep(120.,1360.,t));
    let day = 0.62+2.4*(smoothstep(440.,705.,t)-smoothstep(905.,1220.,t));
    let sun = normalize(vec3f(sin(day),0.48,cos(day)));
    let sky = smoothstep(0.,0.42,climb);
    let skyLight = mix(vec3f(0.91,0.89,0.79),vec3f(0.21,0.59,0.86),smoothstep(-0.25,0.68,dot(ray,radial)));
    let star = pow(hash(floor(pos.xy)),380.)*0.6;
    var color = mix(skyLight,vec3f(0.012,0.026,0.075)+star,sky);
    let hit = surface(eye,ray,split);
    if hit.distance < EMPTY {
        color = material(hit,ray,sun,wind);
    }
    let cloud = sphere(eye,ray,R+14.);
    let d = select(cloud.y,cloud.x,cloud.x>0.);
    if d>0. && d<hit.distance {
        let p = (eye+ray*d)/(R+14.);
        let uv = vec2f(p.x+p.z*0.54,p.y+p.z*0.32)*vec2f(8.,17.) + vec2f(sin(wind),cos(wind));
        let vapor = 0.58*cloud_noise(uv)+0.28*cloud_noise(uv*3.)+0.14*cloud_noise(uv*9.);
        let opacity = smoothstep(0.49-storm*0.32,0.76,vapor);
        let mist = mix(vec3f(0.97,0.98,1.),vec3f(0.24,0.32,0.43),storm);
        color = mix(color,mist*(0.62+0.38*max(dot(p,sun),0.)),opacity*0.82);
    }
    return vec4f(color,1.);
}
