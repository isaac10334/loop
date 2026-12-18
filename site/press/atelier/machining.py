"""Shop operations for Nocturne. Run inside press.py, in centimetres."""
# Use native text, curves and grouped meshes for editable engraving and relief.
from math import tau

ivory = mat('Silk • warm white', (.92,.86,.67),.47)
print_ink = mat('Silk • deep petrol', (.003,.025,.021),.53)
bronze = mat('Aged bronze', (.23,.097,.026),.33,.64)
vernier = mat('Satin brass',(.94,.56,.14),.33,.71)
port = mat('Vitreous ink • cinnabar',(.51,.018,.002),.32,.23)
teal = mat('Deep aqua • enamel',(.001,.175,.188),.29,.45,.35)

# Shallow skin, like the pebbled finish of baked powder on die cast aluminium.
def stipple(m,scale,strength):
    tree=m.node_tree
    n=tree.nodes.new('ShaderNodeTexNoise')
    n.inputs['Scale'].default_value=scale
    n.inputs['Detail'].default_value=2
    bump=tree.nodes.new('ShaderNodeBump')
    bump.inputs['Strength'].default_value=strength
    bump.inputs['Distance'].default_value=.012
    tree.links.new(n.outputs['Fac'],bump.inputs['Height'])
    tree.links.new(bump.outputs[0],tree.nodes['Principled BSDF'].inputs['Normal'])
for m in (shell, ink, seal): stipple(m,210,.21 if m==seal else .11)

def type_on(text, xyz, size, m, parent, horizontal=False, tracking=1.1):
    f=b.data.curves.new(text,'FONT')
    f.body=text
    f.size=size
    f.space_character=tracking
    f.align_x='CENTER'
    f.align_y='CENTER'
    f.extrude=.006
    o=b.data.objects.new(text,f)
    s.collection.objects.link(o)
    o.location=xyz
    if not horizontal: o.rotation_euler.x=pi/2
    return finish(o,'Transfer • '+text,m,0,parent)

def wire(name, points, radius, m, parent, closed=False):
    f=b.data.curves.new(name,'CURVE')
    f.dimensions='3D'
    f.bevel_depth=radius
    f.bevel_resolution=3
    f.use_fill_caps=True
    path=f.splines.new('POLY')
    path.points.add(len(points)-1)
    for v,xyz in zip(path.points,points): v.co=(*xyz,1)
    path.use_cyclic_u=closed
    o=b.data.objects.new(name,f)
    s.collection.objects.link(o)
    return finish(o,name,m,0,parent)

def fastener(x,y,z,parent,axis='z',size=.22):
    shaft('Counterbore',(x,y,z),size*1.28,.04,dusk,axis,.011,parent,32)
    dx,dy,dz={'z':(0,0,.055),'x':(.055,0,0),'y':(0,-.055,0)}[axis]
    shaft('Button screw',(x+dx,y+dy,z+dz),size,.12,steel,axis,.035,parent,32)
    shaft('Hex recess',(x+2.1*dx,y+2.1*dy,z+2.1*dz),size*.47,.012,dusk,axis,0,parent,6)

def band(name,xyz,r,h,m,parent,n=72,axis='z',twist=.028):
    # Profile-milled flutes, one closed strip; axis y turns the handwheel.
    x,y,z=xyz
    verts=[]; faces=[]
    for t in (-.5,.5):
        for j in range(2*n):
            a=tau*j/(2*n)+twist*t
            rad=r if j%2==0 else r-.078
            u,v=rad*cos(a),rad*sin(a)
            verts.append((x+u,y+v,z+t*h) if axis=='z' else (x+u,y-t*h,z+v))
    for j in range(n*2):
        k=(j+1)%(n*2)
        faces.append((j,k,k+n*2,j+n*2))
    mesh=b.data.meshes.new(name)
    mesh.from_pydata(verts,[],faces)
    o=b.data.objects.new(name,mesh); s.collection.objects.link(o)
    return finish(o,name,m,.008,parent)

def decal(name, image, width, height, center, parent, tilt=0):
    m=mat(name,(1,1,1),.29,0,.16)
    tree=m.node_tree
    texture=tree.nodes.new('ShaderNodeTexImage')
    texture.image=image
    tree.links.new(texture.outputs['Color'],tree.nodes['Principled BSDF'].inputs['Base Color'])
    b.ops.mesh.primitive_plane_add(size=1,location=center)
    o=b.context.object
    for v in o.data.vertices:
        v.co.x *= width; v.co.y *= height
    o.rotation_euler.x=radians(tilt)
    return finish(o,name,m,0,parent)

# Editable native gate. Use our own artwork for the slide, not a stock texture.
image=b.data.images.load(str(Path(__file__).resolve().parent.parent/'art'/'halftone.webp'))
image.pack()
decal('Nocturne • positive',image,7.42,5.94,(0,-.95,18.472),head)
decal('Nocturne • impression',image,pw,ph,front+travel*ph*.5+Vector((0,0,.02)),proof,angle)
for x in (-4.16,4.16):
    # Slide notches, locating dots and a locking tab.
    for j in range(7): block('Film rebate',(x,j*.78-3.27,18.359),(.35,.39,.03),ivory,.014,head)
    shaft('Guide pip',(x,2.20,18.38),.18,.13,red if x<0 else brass,'z',.03,head)
block('Pull tab',(0,3.19,18.03),(3.41,1,.43),dusk,.16,head)
for j in range(4): block('Thumb comb',(0,2.94+j*.16,18.27),(2.43,.07,.09),steel,.034,head)

# Two-piece lamp casting: vented scalp, black gasket, front transfer and fasteners.
wire('Lid seam',[(x,y,16.4) for x,y in [(-5.66,-5.93),(5.66,-5.93)]+[(5.66+1.30*sin(pi*j/48),-4.62-1.30*cos(pi*j/48)) for j in range(1,25)]+[(6.96,4.7)]],.036,bronze,head)
for i in range(12):
    y=-3.69+i*.677
    block('Louvre throat',(6.941,y,15.24),(.065,.245,1.43),dusk,.029,head,12)
    block('Louvre return',(6.99,y+.15,15.24),(.16,.115,1.45),shell,.05,head,12)
for x in (-5.84,5.84):
    fastener(x,-5.929,15.29,head,'y',.204)
    for y in (-4.55,4.58): fastener(x,y,17.923,head,size=.194)
wire('Continuous path', [(-4.11+1.006*cos(tau*j/96),-5.985,15.32+.48*sin(2*tau*j/96)) for j in range(96)],.093,port,head,True)
type_on('loop',( -1.02,-5.958,15.36),1.56,print_ink,head,tracking=.96)
type_on('OP  /  02',(3.46,-5.958,15.35),.56,print_ink,head,tracking=1.21)
block('Index',(0,-5.925,16.42),(.21,.09,.34),red,.026,head)

# Projector objective, two nested barrels. Reeded focus ring and distance marks.
band('Fluted focus ring',(0,-.72,11.22),4.49,.85,dusk,head,104)
for j in range(48):
    a=tau*j/48
    o=block('Aperture graduation',(4.869*sin(a),-.72-4.869*cos(a),12.62),(.058,.03,.55 if j%4==0 else .26),print_ink,.009,head)
    o.rotation_euler.z=a
for j,distance in enumerate(['1','1.4','2','2.8','4','5.6','8','11','16']):
    a=(j-3)*pi/9
    o=type_on(distance,(4.691*sin(a),-.72-4.691*cos(a),11.93),.39,print_ink,head)
    o.rotation_euler.z=a
block('Datum',(0,-6.009,13.55),(.17,.07,.55),red,.03,head)
shaft('Coating collar',(0,-.72,9.24),3.55,.24,brass,'z',.06,head)
shaft('Projection exit',(0,-.72,9.09),3.31,.15,glass,'z',.06,head)
for side in (-1,1):
    x=side*11.38
    # Telescoping columns. The upper rod remains engaged at full extension.
    shaft('Telescoping ram',(x,5,11.1),.466,6.3,steel,'z',.064,head)
    shaft('Bridge lock',(x,5.1,17.36),.71,.33,brass,'z',.089,head)
    shaft('Bridge lock • socket',(x,5.1,17.55),.31,.07,dusk,'z',0,head,6)
    pts=[]
    for j in range(300):
        a=j/299
        pts.append((x+.827*sin(12*pi*a),5+.827*cos(12*pi*a),11.59+2.18*a))
    wire('Return spring',pts,.104,steel,bed)
    for j in range(4):
        block('Bridge fins',(side*(7.99+j*.63),5.1,17.391),(.29,2.42,.051),dusk,.02,head)
    # Side covers, enamel hand-inlay, registration datum, inlet marks.
    for y in (-6.82,1.63,6.82): fastener(12.708,y,3.12,bed,'x') if side>0 else None
    for z in (3.92,5.48): fastener(x,-8.465,z,bed,'y',.22)
    for y in (-6.96,1.46): fastener(x,y,6.88,bed,'z',.24)
    block('Flank inset',(x,-2.99,6.876),(1.29,7.09,.061),ink,.03)
    for j in range(13):
        block('Scale',(x-side*.29,-6.03+j*.5,6.915),(.56 if j%4==0 else .29,.06,.03),ivory,.009)
    block('Feed index',(x,-7.07,6.994),(1.04,.19,.06),port,.029)
    # Raised ways have a captive brass skid. Film-to-paper transfer sits below the plate.
    block('Dovetail',(side*9.57,-.44,6.995),(.56,12.97,.16),brass,.059)
    block('Light seal',(side*8.73,-.39,6.922),(.28,13.28,.16),dusk,.059)
    for y in (1.71,4.93): shaft('Travel stop',(side*8.81,y,6.77),.38,.4,brass)
    for x2 in (8.54,8.91): shaft('Witness stripe',(side*x2,-6.52,3.77),1.346,.097,ivory,'x',.01)
block('Contact aperture',(0,0,5.65),(16.9,10,.46),dusk,.18)
block('Transfer window',(0,0,5.91),(14,9.38,.21),glass,.092)
shaft('Illumination well',(0,0,6.06),4.5,.26,brass,'z',.05)
shaft('Field stop',(0,0,6.18),4.23,.17,dusk,'z',.04)
shaft('Condensing glass',(0,0,6.25),3.64,.1,teal,'z',.032)
for i in range(13): block('Baffle slot',(12.695,1.12+i*.442,4.68),(.095,.16,1.52),dusk,.042,bed,-21)

# Repeating patterns are native meshes (not hundreds of separate objects).
def mesh_screen(lines):
    verts=[]; faces=[]
    if not lines:
        for j in range(22):
            for k in range(34):
                x=-7.72+.46*k+.23*(j%2); y=-5.78+.455*j
                ix=len(verts)
                for i in range(12): verts.append((x+.121*cos(tau*i/12),y+.121*sin(tau*i/12),8.041))
                faces.append(tuple(range(ix,ix+12)))
    else:
        for j in range(50):
            y=-5.80+j*.196
            for i in range(48):
                x=-7.88+i*.335
                line=y+.072*sin(x*2.36+j*.14)
                ix=len(verts)
                verts.extend([(x,line-.04,8.04),(x,line+.04,8.04)])
                if i: faces.append((ix-2,ix,ix+1,ix-1))
    mesh=b.data.meshes.new('Etched rulings')
    mesh.from_pydata(verts,[],faces)
    o=b.data.objects.new('Screen',mesh); s.collection.objects.link(o)
    return finish(o,'Etched wave' if lines else 'Etched dot',print_ink,0,screen)
dots=mesh_screen(False)
lines=mesh_screen(True)
raised=b.data.objects['Raised screen']
beam=b.data.objects['Latch beam']
legend=type_on('01   /   HALFTONE',(-3.43,-8.111,7.63),.78,ivory,screen,tracking=1.17)
backplate=block('Legend inlay',(-3.53,-8.105,7.595),(10.52,.061,1.21),port,.029,screen)
legend.location.y=-8.159
for x in (-9.62,9.62): fastener(x,-8.108,7.58,screen,'y',.242)
for x in (-8.88,8.88):
    for y in (-5.56,3.42): fastener(x,y,7.938,screen,'z',.225)
# Two asymmetrical locating teeth under the mask.
for x,r in ((-6,.37),(5,.52)):
    block('Code key',(x,5.31,7.5),(r,.66,.63),brass,.13,screen)
for j in range(7):
    block('Pawl witness',(3.44+.29*j,-8.105,7.6),(.09,.07,.47 if j%3 else .82),ivory,.03,screen)

def select(line):
    dots.hide_render=dots.hide_viewport=line
    lines.hide_render=lines.hide_viewport=not line
    beam.data.materials[0]=teal if line else red
    backplate.data.materials[0]=ink if line else port
    raised.data.materials[0]=brass if line else glass
    legend.data.body='02   /   ENGRAVING' if line else '01   /   HALFTONE'
select(False)
shaft('Escutcheon',(6.76,-8.14,7.57),1.31,.26,bronze,'y',.08,screen)
shaft('Locking witness',(6.76,-8.37,7.57),1.17,.32,dusk,'y',.06,screen)
band('Grip fluting',(6.76,-8.95,7.57),1.117,.82,vernier,latch,40,'y',.16)
shaft('Turn boss',(6.76,-9.39,7.57),.89,.22,vernier,'y',.07,latch)
shaft('Lock recess',(6.76,-9.52,7.57),.704,.083,bronze,'y',.04,latch)
shaft('Button enamel',(6.76,-9.56,7.57),.614,.055,ink,'y',.018,latch)
block('Turn index',(6.76,-9.61,7.93),(.17,.069,.765),ivory,.027,latch)

# Palm grip has a rubber inset, an indexed collar and a through bolt.
for x in (13.36,13.57,16.74,16.95): shaft('Grip rings',(x,2.02,13.33),1.283,.087,port,'x',.022,knob)
for x,r,h,m in ((17.65,.87,.23,dusk),(17.82,.67,.19,brass),(17.934,.31,.08,dusk)):
    shaft('Grip hub',(x,2.02,13.33),r,h,m,'x',.052,knob)
shaft('Axle cap',(14.732,-4,3.7),.35,.14,dusk,'x',.05,bed,6)
# Side inspection plate and local mechanical stop marks.
for a in (-.78,-.5,-.26,0,.26,.5,.78):
    wire('Stroke index',[(12.709,-4+sin(a)*r,3.7+cos(a)*r) for r in (2.17,2.54)],.047,print_ink,bed)
