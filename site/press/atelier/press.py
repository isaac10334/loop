"""Nocturne / bench optical press. Blender 5.3 background script, dimensions in cm.
blender -b --factory-startup --python-exit-code 1 -P press.py -- study output 8 720
"""
import bpy as b
from mathutils import Vector
from bpy_extras.object_utils import world_to_camera_view
from pathlib import Path
from math import sin, cos, radians, pi, atan2, hypot
import sys, json
mode, directory, samples, size = sys.argv[sys.argv.index('--')+1:]
out = Path(directory).resolve()
out.mkdir(parents=True, exist_ok=True)
b.ops.wm.read_factory_settings(use_empty=True)
s = b.context.scene
s.unit_settings.system = 'METRIC'
s.unit_settings.scale_length = 0.01
s.render.engine = 'CYCLES'
s.cycles.samples = int(samples)
s.cycles.max_bounces = 5
s.cycles.use_denoising = True
s.render.film_transparent = True
s.render.resolution_x, s.render.resolution_y = int(size), round(int(size)*.9)
s.render.resolution_percentage = 100
s.render.image_settings.file_format = 'PNG'
s.render.image_settings.color_mode = 'RGBA'
s.render.image_settings.color_depth = '8'
s.view_settings.view_transform = 'AgX'
s.view_settings.look = 'AgX - Medium High Contrast'
c = b.context.preferences.addons['cycles'].preferences
if any(d.type == 'OPTIX' for d in c.get_devices_for_type('OPTIX')):
    c.compute_device_type = 'OPTIX'
    for d in c.devices: d.use = d.type == 'OPTIX'
    s.cycles.device = 'GPU'
s.world = b.data.worlds.new('High north light')
s.world.use_nodes = True
s.world.node_tree.nodes['Background'].inputs[0].default_value = (.78,.87,.97,1)
s.world.node_tree.nodes['Background'].inputs[1].default_value = .36

def mat(name, rgb, rough=.35, metal=0, coat=0):
    m = b.data.materials.new(name)
    m.use_nodes = True
    p = m.node_tree.nodes['Principled BSDF']
    p.inputs['Base Color'].default_value = (*rgb,1)
    p.inputs['Roughness'].default_value = rough
    p.inputs['Metallic'].default_value = metal
    p.inputs['Coat Weight'].default_value = coat
    m.diffuse_color = (*rgb,1)
    return m

shell = mat('Bone • baked enamel',(.72,.623,.422),.29,.14,.26)
ink = mat('Juniper • stove enamel',(.009,.075,.079),.27,.33,.32)
dusk = mat('Black oxide',(.013,.021,.023),.32,.58)
seal = mat('Rubber • pressure rollers',(.008,.012,.014),.64)
steel = mat('Ground steel',(.6,.65,.66),.24,.93)
chrome = mat('Bright nickel',(.69,.72,.72),.15,1)
brass = mat('Tumbled brass',(.70,.39,.117),.25,.85)
red = mat('Vermilion • lacquer',(.81,.05,.008),.26,.14,.42)
paper = mat('Proof stock',(.96,.86,.65),.85)
glass = mat('Blue coating',(.027,.36,.41),.12,.42,.7)

# A small scene graph. Every serviceable assembly has its own origin and stop.
def part(name, origin=(0,0,0)):
    o = b.data.objects.new(name,None)
    s.collection.objects.link(o)
    o.location = origin
    o.empty_display_size = 1
    return o
bed = part('01 • Bed and registration fence')
head = part('02 • Optical head / +Z lift', (0,0,9))
screen = part('03 • Screen / −Y extraction', (0,-7,7.5))
handle = part('04 • Throw / +X axle', (14,-4,3.7))
proof = part('05 • Proof / delivery tangent', (0,-8.6,2.36))

knob = part('06 • Palm grip / +X shaft', (15.33,2.02,13.33))
latch = part('07 • Index wheel / −Y shaft',(6.76,-9.56,7.57))
b.context.view_layer.update()

def finish(o, name, m, edge, parent):
    o.name = name
    o.data.materials.append(m)
    o.parent = parent
    o.matrix_parent_inverse = parent.matrix_world.inverted()
    if edge:
        mod = o.modifiers.new('Tool radius','BEVEL')
        mod.width = edge
        mod.segments = 5
        mod.harden_normals = True
        mod = o.modifiers.new('Weighted normals','WEIGHTED_NORMAL')
        mod.keep_sharp = True
    return o

def block(name, xyz, whd, m, edge=.08, parent=bed, tilt=0):
    b.ops.mesh.primitive_cube_add(size=1, location=xyz)
    o = b.context.object
    for v in o.data.vertices:
        for k in range(3): v.co[k] *= whd[k]
    o.rotation_euler.x = radians(tilt)
    return finish(o,name,m,edge,parent)

def shaft(name,xyz,r,h,m,axis='z',edge=.04,parent=bed,segments=80):
    rot = {'x':(0,pi/2,0),'y':(pi/2,0,0),'z':(0,0,0)}[axis]
    b.ops.mesh.primitive_cylinder_add(vertices=segments,radius=r,depth=h,location=xyz,rotation=rot)
    o=b.context.object
    for f in o.data.polygons: f.use_smooth=len(f.vertices)==4
    return finish(o,name,m,edge,parent)

# Bench casting and separate satin carriage.
for x in (-10,10):
    for y in (-5.8,6): shaft('Isolation foot',(x,y,.38),1.36,.76,seal,edge=.17)
block('Cast aluminium sole',(0,0,1.35),(25,16.8,1.7),ink,.65)
block('Bright lip',(0,-.16,2.15),(24,16.75,.27),steel,.115)
block('Printing table',(0,1.4,3.87),(22,13.4,3.25),ink,.28)
for x in (-11.38,11.38):
    block('Roller bearing cover',(x,0,4.25),(2.65,16.9,5.2),shell,.95)
    block('Column socket',(x,5.1,8.45),(2.25,4.45,5.4),ink,.7)
    shaft('Guide post',(x,5,12.43),.67,3.05,chrome)
    shaft('Shoulder',(x,5,11.2),.88,.68,brass)
shaft('Roller axle',(0,-6.52,3.77),.63,24.4,chrome,'x')
shaft('Feed',(0,-6.52,3.77),1.34,19.68,seal,'x',.12)
for x in (-9.58,9.58): shaft('Bearer',(x,-6.52,3.77),1.38,.57,steel,'x')
shaft('Inking roll',(0,-4.07,5.06),1.0,19.7,red,'x',.12)
shaft('Metering blade',(0,-2.51,5.69),.55,19.7,steel,'x')
for x in (-9.9,9.9): block('Way',(x,.66,6.62),(1.35,14.22,.68),steel,.21)
block('Cartridge',(0,-1,7.46),(19.64,12.3,.92),dusk,.22,screen)
block('Raised screen',(0,-1,7.95),(16,10,.15),glass,.07,screen)
block('Latch beam',(0,-7.36,7.57),(20.9,1.47,1.79),red,.35,screen)
shaft('Release wheel',(6.76,-8.62,7.57),1.02,1.48,brass,'y',.15,latch)
# Split optical stand and suspended projection lens.
block('Bridge',(0,5.16,15.67),(25.1,5.5,3.42),ink,1.16,head)
block('Lamp house',(0,.08,15.8),(13.9,12,4.24),shell,1.28,head)
block('Gate',(0,-.75,17.95),(9.37,7.24,.78),dusk,.32,head)
block('Slide',(0,-.95,18.36),(7.1,5.6,.18),glass,.07,head)
for z,r,h,m in [(13.63,5.3,1.04,ink),(12.67,4.87,1.05,steel),(11.93,4.66,.52,brass),(11.09,4.39,1.35,dusk),(10.18,4.21,.54,chrome),(9.57,3.89,.67,ink)]:
    shaft('Focuser',(0,-.72,z),r,h,m,'z',.12,head)
# Lever, bearing and press-fit grip.
for x,r,h,m in [(12.95,2.08,.75,ink),(13.42,1.56,.43,chrome),(13.97,1.3,.97,dusk)]:
    shaft('Clutch',(x,-4,3.7),r,h,m,'x',.13)
block('Crank arm',(14.16,-.99,8.5),(.82,1.17,11.7),steel,.31,handle,-32)
shaft('Palm grip',(15.33,2.02,13.33),1.28,4.78,red,'x',.55,knob)
shaft('Thumb cap',(14.56,-4,3.7),.82,.35,brass,'x',.12,bed)
# The proof bends shallowly off the nip. A straight tangent projects as a CSS affine plane.
pw=19.28
ph=pw*.8
angle=8
front=Vector((0,-8.25,2.34))
travel=Vector((0,-cos(radians(angle)),-sin(radians(angle))))
blank=block('Stock',front+travel*ph*.5,(pw,ph,.034),paper,.015,proof,angle)

recipe=Path(__file__).with_name('machining.py')
exec(compile(recipe.read_text(encoding='utf-8'),str(recipe),'exec'))

def point(o,target): o.rotation_euler = (Vector(target)-o.location).to_track_quat('-Z','Y').to_euler()
def lamp(name,where,power,width,color,height=None):
    b.ops.object.light_add(type='AREA', location=where)
    o = b.context.object
    o.name = name
    o.data.energy = power
    o.data.shape = 'RECTANGLE' if height else 'DISK'
    o.data.size=width
    if height: o.data.size_y=height
    o.data.color = color
    point(o,(0,0,7))
lamp('Large silk',(-18,-22,34),14600,26,(1,.91,.78))
lamp('Strip • rim',(6,23,24),13000,21,(.84,.96,1),5)
lamp('Edge card',(30,-7,13),4950,10,(1,.91,.79),19)
b.ops.object.camera_add()
cam=s.camera=b.context.object
cam.data.type='ORTHO'
cam.data.clip_end=400

def camera(az,el,scale,center):
    a,e=radians(az),radians(el)
    cam.location = Vector(center)+Vector((sin(a)*cos(e),-cos(a)*cos(e),sin(e)))*96
    point(cam,center)
    cam.data.ortho_scale=scale
    b.context.view_layer.update()

def render(name):
    s.render.filepath = str(out / (name+'.png'))
    b.ops.render.render(write_still=True)

if mode=='study':
    for i,pose in enumerate([(28,30,44,(0,-5,7)),(38,42,46,(0,-5,7)),(19,36,44,(0,-5,7))]):
        camera(*pose)
        render('study'+str(i))
else:
    camera(26,34,43,(.8,-5,7.18))
    # Project the actual delivery plane and pivots rather than hand-fitting CSS.
    def uv(where):
        v = world_to_camera_view(s,cam,Vector(where))
        return [round(v.x,6),round(1-v.y,6)]
    def vector(delta):
        a,z=uv(delta),uv((0,0,0))
        return [round(a[i]-z[i],6) for i in range(2)]
    # Project the rigid throw around the axle; the free-spinning grip stays parallel to it.
    def swing(angle):
        a=radians(angle)
        return Vector((0,6.02*(cos(a)-1)-9.63*sin(a),6.02*sin(a)+9.63*(cos(a)-1)))
    lift=4.26
    rail=13.74
    points = dict(origin=uv(front-Vector((pw/2,0,0))), width=vector((pw,0,0)),
                  feed=vector(travel*ph), pivot=uv(handle.location), grip=uv(knob.location),
                  pin=uv((14,2.02,13.33)), stroke=[vector(swing(i*5)) for i in range(16)],
                  latch=uv(latch.location), slide=uv((0,-1,18.5)),
                  rail=vector((0,-rail,0)), lift=vector((0,0,lift)))
    (out/'geometry.json').write_text(json.dumps(points,indent=2)+'\n')
    # The keyed screen rides above the cover and the optical barrel clears both masks.
    assert 7.46-.92/2 > 6.85 and 9.09-.075 > 7.95+.075
    assert 5.64-rail < -7.95 and 7.95+lift < 14.14
    for obj,prop,value in [(handle,'X stroke degrees',75),(head,'Z service stop',lift),
                           (screen,'Y rail span',rail),(proof,'Effective feed',ph),(latch,'Y release degrees',82)]: obj[prop]=value
    if mode in ('layers','column'):
        # Covering objects must not bake black silhouettes into the exposed inner faces.
        def isolate(group, shaded=()):
            for obj in s.objects:
                if obj.parent:
                    enabled=obj.parent==group
                    obj.visible_camera=enabled
                    obj.visible_shadow=obj.visible_glossy=obj.visible_diffuse=enabled or obj.parent in shaded
        for layer,group,shaded in [('bed',bed,()),('optics',head,(bed,screen)),('throw',handle,(bed,)),
                                    ('palm',knob,(handle,)),('latch',latch,(screen,)),
                                    ('dots',screen,(bed,latch)),('lines',screen,(bed,latch))]:
            if mode=='column' and layer not in ('optics','throw'): continue
            select(layer=='lines')
            isolate(group,shaded)
            if group==head:
                # The rams must travel *behind* the spring collars in the browser.
                for obj in s.objects:
                    if obj.parent: obj.visible_camera=obj.name.startswith('Telescoping ram')
                    if obj.parent==bed: obj.visible_shadow=obj.visible_glossy=obj.visible_diffuse=False
                render('rams')
                isolate(group,shaded)
                for obj in s.objects:
                    if obj.name.startswith('Telescoping ram'): obj.visible_camera=False
            if group==handle:
                isolate(group)
            render(layer)
        for obj in s.objects:
            obj.visible_camera=obj.visible_shadow=obj.visible_glossy=obj.visible_diffuse=True
        select(False)
    render('closed')
    if mode in ('layers','rig'):
        def position(rise,extension,unlock,stroke):
            head.location.z=9+rise*lift
            screen.location.y=-7-extension*rail
            latch.location.y=-9.56-extension*rail
            latch.rotation_euler.y=radians(82*unlock)
            handle.rotation_euler.x=radians(75*stroke)
            knob.location=Vector((15.33,2.02,13.33))+swing(75*stroke)
            b.context.view_layer.update()
        position(.08,.08,1,0);render('released')
        position(.11,.59,1,0);render('withdrawn')
        position(.13,1,1,0)
        for o in s.objects:
            if o.parent in (screen,latch): o.visible_camera=False
        render('empty')
        for o in s.objects: o.visible_camera=True
        select(True);position(0,0,0,0);render('replaced')
        position(0,0,0,1);render('pressed')
        # Service pose with framing clearance, used solely for inspection.
        cam.data.ortho_scale=49
        position(1,.52,1,0);render('service')
        select(False);position(0,0,0,0);cam.data.ortho_scale=43
        s.render.filepath='//Nocturne-'
        # Keep a fresh editable scene outside the Pages publication, with the art packed.
        dest=out/'Nocturne.blend'
        if not dest.exists(): b.ops.wm.save_as_mainfile(filepath=str(dest),compress=True)
