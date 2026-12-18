"""Pack only the calibrated transparent passes and a no-script composite. Requires Pillow."""
import json, sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

source, proof = map(Path, sys.argv[1:3])
target = Path(__file__).resolve().parent.parent / 'machine'
target.mkdir(exist_ok=True)
geometry = json.loads((source / 'geometry.json').read_text())
geometry['bounds'] = {}

def layer(name):
    return Image.open(source/(name+'.png')).convert('RGBA')

def write(name,im,q=89):
    # Keep the original coordinate frame, but never decode empty full-frame glass.
    if name != 'poster':
        x,y,right,bottom = im.getchannel('A').getbbox()
        geometry['bounds'][name] = [round(v,7) for v in (x/w,y/h,(right-x)/w,(bottom-y)/h)]
        im = im.crop((x,y,right,bottom))
    im.save(target/(name+'.webp'),quality=q,method=5)

bed = layer('bed')
w,h = bed.size
for name in ('bed','optics','throw','palm','dots','lines','latch','rams'):
    write(name,layer(name),92 if name=='optics' else 88)

# A compact, uneven contact pool under the casting, not a halo around the optics.
shadow=Image.new('RGBA',(w,h),(44,32,19,0))
mask=Image.new('L',(w,h))
base=[(.19,.59),(.36,.365),(.88,.523),(.706,.768)]
ImageDraw.Draw(mask).polygon([(u*w,v*h) for u,v in base],101)
shadow.putalpha(mask.filter(ImageFilter.GaussianBlur(w*.026)))
shadow.save(source/'shadow.png')
write('shadow',shadow,75)
(target/'geometry.json').write_text(json.dumps(geometry,indent=2)+'\n')

# The emerging sheet is an affine projection along the actual exit nip tangent.
x,y = geometry['origin']; a,b = geometry['width']; c,d = geometry['feed']
x,y,a,b,c,d = x*w,y*h,a*w,b*h,c*w,d*h
image = Image.open(proof).convert('RGBA')
xx,yy=image.size
# Leave the trailing edge inside the press.
split = .28
image = image.crop((0,round(yy*split),xx,yy))
D = a*d-b*c
coeff=(d*xx/D,-c*xx/D,(y*c-x*d)*xx/D,-b*yy/D,a*yy/D,(x*b-y*a)*yy/D)
sheet=image.transform((w,h),Image.Transform.AFFINE,coeff,Image.Resampling.BICUBIC)
composite=Image.new('RGBA',(w,h))
for pass_name in ('shadow','rams','bed','sheet','dots','latch','optics','throw','palm'):
    if pass_name=='sheet': composite.alpha_composite(sheet)
    elif (source/(pass_name+'.png')).exists(): composite.alpha_composite(layer(pass_name))
# For the gallery and the progressive drawer, not the loupe or exported artwork.
for plate in ('halftone','engraving'):
    view = Image.open(proof.with_name(plate+'.webp')).resize((500,400),Image.Resampling.LANCZOS)
    view.save(target.parent/'art'/(plate+'-small.webp'),quality=84,method=5)
write('poster',composite.resize((1080,972),Image.Resampling.LANCZOS),86)
