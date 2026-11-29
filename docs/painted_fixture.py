"""A small painted PSD, like one from Photoshop or Procreate: soft shading, line art on its own layer, a hidden sketch.

Used by docs/capture_screenshots.py to show "Bring in your work". Run it directly to write ``fox-painting.psd``.
"""

import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter
from psd_tools import PSDImage
from psd_tools.api.layers import PixelLayer

SIZE = (1600, 1200)


def soft(draw_fn, blur: float = 0) -> Image.Image:
    layer = Image.new("RGBA", SIZE, (0, 0, 0, 0))
    draw_fn(ImageDraw.Draw(layer))
    return layer.filter(ImageFilter.GaussianBlur(blur)) if blur else layer


def painted_fox(path: Path) -> Path:
    def sky(d):
        for y in range(SIZE[1]):
            t = y / SIZE[1]
            d.line([(0, y), (SIZE[0], y)], fill=(int(255 - 60 * t), int(214 - 40 * t), int(170 + 50 * t), 255))
        d.ellipse((1150, 120, 1390, 360), fill=(255, 236, 170, 255))

    def hill(d):
        d.ellipse((-300, 860, 1900, 1700), fill=(126, 170, 110, 255))

    def body(d):
        d.ellipse((540, 520, 1060, 1000), fill=(232, 118, 52, 255))  # body
        d.ellipse((600, 300, 960, 640), fill=(238, 128, 60, 255))  # head
        d.polygon([(620, 380), (640, 190), (760, 330)], fill=(225, 110, 45, 255))  # ears
        d.polygon([(940, 380), (920, 190), (800, 330)], fill=(225, 110, 45, 255))
        d.ellipse((680, 470, 880, 620), fill=(252, 236, 218, 255))  # muzzle
        d.ellipse((1000, 760, 1340, 960), fill=(232, 118, 52, 255))  # tail
        d.ellipse((1220, 800, 1350, 930), fill=(252, 236, 218, 255))

    def shade(d):
        d.ellipse((560, 760, 1040, 1010), fill=(150, 60, 20, 110))

    def lines(d):
        for box in ((540, 520, 1060, 1000), (600, 300, 960, 640), (1000, 760, 1340, 960)):
            d.ellipse(box, outline=(58, 30, 18, 255), width=9)
        d.line([(620, 380), (640, 190), (760, 330)], fill=(58, 30, 18, 255), width=9)
        d.line([(940, 380), (920, 190), (800, 330)], fill=(58, 30, 18, 255), width=9)
        d.ellipse((700, 430, 730, 470), fill=(40, 24, 16, 255))
        d.ellipse((830, 430, 860, 470), fill=(40, 24, 16, 255))
        d.ellipse((762, 500, 798, 530), fill=(40, 24, 16, 255))
        d.arc((730, 500, 830, 580), 20, 160, fill=(58, 30, 18, 255), width=7)

    def sketch(d):
        d.ellipse((520, 280, 1080, 1020), outline=(80, 120, 230, 255), width=4)

    psd = PSDImage.new("RGBA", SIZE)
    for name, image in (("Sky", soft(sky)), ("Hill", soft(hill, 2)), ("Fox paint", soft(body, 1.5)),
                        ("Shading", soft(shade, 24)), ("Line art", soft(lines, 0.8)), ("Sketch", soft(sketch))):
        layer = PixelLayer.frompil(image, psd, name)
        if name == "Sketch":
            layer.visible = False
        psd.append(layer)
    psd.save(path)
    return path


if __name__ == "__main__":
    print(painted_fox(Path(sys.argv[1] if len(sys.argv) > 1 else "fox-painting.psd")))
