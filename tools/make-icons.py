"""Draws the app icon (dotted globe + red plane) and splash screens into the Android project.
Run:  python tools/make-icons.py   (needs Pillow)"""
import math, os
from PIL import Image, ImageDraw

ROOT = os.path.join(os.path.dirname(__file__), '..', 'android', 'app', 'src', 'main', 'res')
BG = (245, 245, 243)
INK = (24, 24, 24)
RED = (229, 55, 43)
PLANE = [(12, 3), (12.8, 3.3), (13.2, 4.8), (13.2, 9.7), (20.2, 13.7), (20.2, 15.5), (13.2, 13.3), (13.2, 17.5), (15.2, 19), (15.2, 20.5),
         (12, 19.4), (8.8, 20.5), (8.8, 19), (10.8, 17.5), (10.8, 13.3), (3.8, 15.5), (3.8, 13.7), (10.8, 9.7), (10.8, 4.8), (11.2, 3.3)]


def art(size, globe_frac=0.62, transparent=False):
    """Globe + plane centred in a square of `size` px (drawn 4x bigger, then shrunk for smooth edges)."""
    S = size * 4
    img = Image.new('RGBA', (S, S), (0, 0, 0, 0) if transparent else BG + (255,))
    d = ImageDraw.Draw(img)
    cx = cy = S / 2
    R = S * globe_frac / 2
    # globe body: white disc with a soft rim
    d.ellipse([cx - R, cy - R, cx + R, cy + R], fill=(255, 255, 255, 255), outline=(225, 225, 221, 255), width=max(1, int(S * 0.004)))
    # dots on a latitude/longitude grid, seen from slightly above, so they bunch up towards the edge like a real globe
    tilt = math.radians(-18)
    step = 7.5
    for lat in range(-84, 85, 6):
        la = math.radians(lat)
        n = max(1, int(round(360 / step * math.cos(la))))
        for k in range(n):
            lo = math.radians(k * 360 / n + 8)
            x, y, z = math.cos(la) * math.sin(lo), math.sin(la), math.cos(la) * math.cos(lo)
            y, z = y * math.cos(tilt) - z * math.sin(tilt), y * math.sin(tilt) + z * math.cos(tilt)
            if z <= 0.05:
                continue
            r = S * 0.0105 * (0.35 + 0.65 * z)
            px, py = cx + x * R * 0.96, cy - y * R * 0.96
            d.ellipse([px - r, py - r, px + r, py + r], fill=INK + (255,))
    # red plane flying across, with a white outline so it stands off the dots
    ang = math.radians(45)
    ox, oy = cx + R * 0.08, cy - R * 0.08

    def plane(sc):
        out = []
        for (px, py) in PLANE:
            x, y = (px - 12) * sc, (py - 11.8) * sc
            out.append((ox + x * math.cos(ang) - y * math.sin(ang), oy + x * math.sin(ang) + y * math.cos(ang)))
        return out
    d.polygon(plane(R * 0.062), fill=(255, 255, 255, 255))   # white halo: the same plane, a little bigger
    d.polygon(plane(R * 0.050), fill=RED + (255,))
    return img.resize((size, size), Image.LANCZOS)


def save(img, rel):
    path = os.path.join(ROOT, rel)
    if os.path.exists(path) or os.path.isdir(os.path.dirname(path)):
        img.save(path)


DENS = {'mdpi': 1, 'hdpi': 1.5, 'xhdpi': 2, 'xxhdpi': 3, 'xxxhdpi': 4}
for name, f in DENS.items():
    legacy = int(48 * f)
    sq = art(legacy, 0.80)
    save(sq.convert('RGB'), f'mipmap-{name}/ic_launcher.png')
    # round legacy icon: same art cut to a circle
    m = Image.new('L', (legacy, legacy), 0); ImageDraw.Draw(m).ellipse([0, 0, legacy - 1, legacy - 1], fill=255)
    rnd = Image.new('RGBA', (legacy, legacy), (0, 0, 0, 0)); rnd.paste(sq, (0, 0), m)
    save(rnd, f'mipmap-{name}/ic_launcher_round.png')
    # adaptive icon foreground: 108dp canvas, art kept inside the 66dp safe zone
    fg = int(108 * f)
    save(art(fg, 0.56, transparent=True), f'mipmap-{name}/ic_launcher_foreground.png')

# adaptive icon background colour
vals = os.path.join(ROOT, 'values', 'ic_launcher_background.xml')
with open(vals, 'w', encoding='utf-8') as fh:
    fh.write('<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#F5F5F3</color>\n</resources>\n')

# splash screens: replace every splash.png with the globe on the app's background, same size as before
for dirpath, _, files in os.walk(ROOT):
    for fn in files:
        if fn == 'splash.png':
            p = os.path.join(dirpath, fn)
            w, h = Image.open(p).size
            s = Image.new('RGB', (w, h), BG)
            g = art(int(min(w, h) * 0.42), 0.9, transparent=True)
            s.paste(g, ((w - g.width) // 2, (h - g.height) // 2), g)
            s.save(p)

art(512, 0.8).convert('RGB').save(os.path.join(os.path.dirname(__file__), 'icon-preview.png'))
print('icons and splash screens written')
