#!/usr/bin/env python3
"""Generate build/icon.png (1024px) and build/icon.icns using only the stdlib + macOS sips/iconutil."""
import math, os, struct, subprocess, zlib

N = 1024
OUT = os.path.join(os.path.dirname(__file__), '..', 'build')
os.makedirs(OUT, exist_ok=True)

def inside_round(x, y, r=210):
    cx = min(max(x, r), N - r); cy = min(max(y, r), N - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r

def arch(x, y, cx, base, rad):
    if y >= base: return abs(x - cx) <= rad and y <= base + 230
    return (x - cx) ** 2 + (y - base) ** 2 <= rad * rad

def sample(x, y):
    if not inside_round(x, y): return (0, 0, 0, 0)
    t = y / N
    bg = (int(10 + 0 * t), int(108 + 90 * t), int(255 - 20 * t))
    cx, base = 512, 520
    outer = arch(x, y, cx, base, 300)
    inner = arch(x, y, cx, base, 190)
    if outer and not inner: return (255, 255, 255, 255)
    if inner:
        # light beam through the tunnel
        if abs(y - 640) < 22 and 380 < x < 650: return (255, 255, 255, 235)
        return (8, 60, 150, 255)
    return bg + (255,)

rows = []
for y in range(N):
    row = bytearray([0])
    for x in range(N):
        px = [sample(x + dx, y + dy) for dx in (0.25, 0.75) for dy in (0.25, 0.75)]
        a = sum(p[3] for p in px) // 4
        if a == 0: row += b'\0\0\0\0'; continue
        n = sum(1 for p in px if p[3]) or 1
        r = sum(p[0] for p in px if p[3]) // n; g = sum(p[1] for p in px if p[3]) // n; b = sum(p[2] for p in px if p[3]) // n
        row += bytes((r, g, b, a))
    rows.append(bytes(row))

def chunk(t, d):
    c = struct.pack('>I', len(d)) + t + d
    return c + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)

png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', N, N, 8, 6, 0, 0, 0)) \
    + chunk(b'IDAT', zlib.compress(b''.join(rows), 9)) + chunk(b'IEND', b'')
src = os.path.join(OUT, 'icon.png')
open(src, 'wb').write(png)

iconset = os.path.join(OUT, 'icon.iconset')
os.makedirs(iconset, exist_ok=True)
for size in (16, 32, 128, 256, 512):
    for scale in (1, 2):
        px = size * scale
        name = f'icon_{size}x{size}{"@2x" if scale == 2 else ""}.png'
        subprocess.run(['sips', '-z', str(px), str(px), src, '--out', os.path.join(iconset, name)], check=True, capture_output=True)
subprocess.run(['iconutil', '-c', 'icns', iconset, '-o', os.path.join(OUT, 'icon.icns')], check=True)
subprocess.run(['rm', '-rf', iconset])
print('wrote', src, 'and icon.icns')
