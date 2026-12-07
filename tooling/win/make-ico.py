#!/usr/bin/env python3
"""Make the Windows app icon from the artwork the macOS app icon is made from (tooling/build-app.sh).

  python3 -I tooling/win/make-ico.py assets/melon-logo-soft3d-transparent.png engine/overlay/melon/desktop_shell/resources/melon.ico   (official)
  python3 -I tooling/win/make-ico.py assets/melon-logo-titanium.png engine/overlay/melon/desktop_shell/resources/melon-titanium.ico
"""
import os
import struct
import subprocess
import sys
import tempfile

SIZES = (16, 24, 32, 48, 64, 128, 256)

source, out = sys.argv[1], sys.argv[2]
with tempfile.TemporaryDirectory() as tmp:
    images = []
    for size in SIZES:
        png = os.path.join(tmp, f"{size}.png")
        subprocess.run(["sips", "-z", str(size), str(size), source, "--out", png], check=True, capture_output=True)
        with open(png, "rb") as f:
            images.append(f.read())

# An .ico is a directory of entries followed by the images, which may be PNG files as they are.
offset = 6 + 16 * len(SIZES)
data = struct.pack("<HHH", 0, 1, len(SIZES))
for size, image in zip(SIZES, images):
    data += struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(image), offset)
    offset += len(image)
with open(out, "wb") as f:
    f.write(data + b"".join(images))
