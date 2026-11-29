"""Exports for classic animation software. No AI here: the artist's strokes, written out faithfully.

- **SVG**: vector, one ``<g>`` per layer (imported pixel layers ride along as embedded PNGs) (Inkscape layer markup, so Illustrator, Inkscape, Adobe Animate, Toon
  Boom Harmony, and OpenToonz see named layers). Each stroke stays an editable centerline path; a stroke drawn
  with changing pen pressure is split into runs of equal width, exactly as the studio paints it. Erasers become
  masks over the strokes drawn before them, and hidden layers stay in the file, hidden. AI strokes carry
  ``class="ai"`` so provenance survives the trip.
- **PSD**: layered raster (Photoshop, Harmony, Adobe Animate, TVPaint, Clip Studio, Krita, OpenToonz), one pixel
  layer per Underdraw layer, with its name, opacity, and visibility. Written here directly, with Photoshop's own
  default compression (PackBits RLE), each layer trimmed to its ink.
- **ORA**: OpenRaster (Krita, GIMP, MyPaint): a zip of layer PNGs and a stack.xml.
- **PNG**: the visible drawing on transparency, the full canvas (keeps registration across assets) or trimmed.
- **ZIP**: all of the above, one transparent PNG per layer (for compositing tools and cut-out rigs), the
  native layered strokes (``strokes.json``), and ``metadata.json`` (name, tags, description, version, art math,
  and the authorship trail).
"""

import base64
import io
import json
import re
import struct
import zipfile
from datetime import datetime, timezone
from xml.sax.saxutils import escape, quoteattr

from PIL import Image as PILImage

from backend.library import CANVAS_HEIGHT, CANVAS_WIDTH, png_bytes, raster_pixels, render_layer, render_sheet, with_opacity
from backend.models import Layer, Stroke

FORMATS = {
    "svg": ("image/svg+xml", "svg"),
    "png": ("image/png", "png"),
    "psd": ("image/vnd.adobe.photoshop", "psd"),
    "ora": ("image/openraster", "ora"),
    "zip": ("application/zip", "zip"),
}
MAX_SCALE = 4
TRIM_PAD = 12  # px (at scale 1) around trimmed ink


def slug(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:60] or "asset"


def ink_box(layers: list[Layer], pad: int = TRIM_PAD) -> tuple[int, int, int, int]:
    """The visible ink's pixel box at scale 1 (padded, inside the canvas), or the whole canvas when blank."""
    box = render_sheet(layers).getchannel("A").getbbox()
    if box is None:
        return 0, 0, CANVAS_WIDTH, CANVAS_HEIGHT
    left, top, right, bottom = box
    return max(0, left - pad), max(0, top - pad), min(CANVAS_WIDTH, right + pad), min(CANVAS_HEIGHT, bottom + pad)


# ---------------------------------------------------------------- SVG
def _num(value: float) -> str:
    text = f"{value:.2f}".rstrip("0").rstrip(".")
    return "0" if text in ("", "-0") else text


def _xy(point) -> str:
    return f"{_num(point.x * CANVAS_WIDTH)} {_num(point.y * CANVAS_HEIGHT)}"


def pressure_runs(stroke: Stroke) -> list[tuple[int, list]]:
    """Consecutive segments that share a width (a segment is as wide as the pen at its end point, like the
    studio's renderer), so a pressure stroke becomes a few plain paths instead of an outline blob."""
    points = stroke.points
    width = lambda p: max(1, round(stroke.width * (0.25 + p.pressure)))  # noqa: E731
    if len(points) == 1:
        return [(width(points[0]), points)]
    runs: list[tuple[int, list]] = []
    for previous, point in zip(points, points[1:]):
        w = width(point)
        if runs and runs[-1][0] == w:
            runs[-1][1].append(point)
        else:
            runs.append((w, [previous, point]))
    return runs


def stroke_svg(stroke: Stroke, color: str | None = None) -> str:
    color = color or stroke.color
    parts = []
    if stroke.fill and len(stroke.points) > 2:
        parts.append(f'<path d="M{" L".join(_xy(p) for p in stroke.points)} Z" fill="{stroke.fill}" stroke="none"/>')
    for width, points in pressure_runs(stroke):
        if len(points) == 1:
            p = points[0]
            parts.append(f'<circle cx="{_num(p.x * CANVAS_WIDTH)}" cy="{_num(p.y * CANVAS_HEIGHT)}" r="{_num(width / 2)}" fill="{color}"/>')
        else:
            parts.append(f'<path d="M{" L".join(_xy(p) for p in points)}" stroke-width="{width}"/>')
    # One group per stroke, so it selects and moves as one thing in Animate or Illustrator.
    provenance = f' class="{"ai" if stroke.ai else "kit"}"' if stroke.ai or stroke.kit else ""
    return f'<g{provenance} stroke="{color}" fill="none">{"".join(parts)}</g>'


def layer_svg(index: int, layer: Layer) -> str:
    """A layer's imported pixels (an embedded PNG), then its strokes in drawing order; each eraser masks everything drawn
    before it on this layer."""
    content, masks = "", []
    picture = raster_pixels(layer.raster.id) if layer.raster else None
    if picture is not None:
        box = layer.raster
        content = (f'<image x="{_num(box.x * CANVAS_WIDTH)}" y="{_num(box.y * CANVAS_HEIGHT)}" width="{_num(box.w * CANVAS_WIDTH)}" '
                   f'height="{_num(box.h * CANVAS_HEIGHT)}" preserveAspectRatio="none" '
                   f'href="data:image/png;base64,{base64.b64encode(png_bytes(picture)).decode("ascii")}"/>')
    for n, stroke in enumerate(layer.strokes):
        if stroke.erase:
            mask_id = f"erase-{index}-{n}"
            masks.append(f'<mask id="{mask_id}" maskUnits="userSpaceOnUse" x="0" y="0" width="{CANVAS_WIDTH}" '
                         f'height="{CANVAS_HEIGHT}"><rect width="{CANVAS_WIDTH}" height="{CANVAS_HEIGHT}" fill="#fff"/>'
                         f"{stroke_svg(stroke, '#000')}</mask>")
            content = f'<g mask="url(#{mask_id})">{content}</g>' if content else ""
        else:
            content += stroke_svg(stroke)
    attrs = (f' id="layer-{index + 1}" inkscape:groupmode="layer" inkscape:label={quoteattr(layer.name)}'
             f' stroke-linecap="round" stroke-linejoin="round"')
    if layer.opacity < 1:
        attrs += f' opacity="{_num(layer.opacity)}"'
    if not layer.visible:
        attrs += ' style="display:none"'
    defs = f"<defs>{''.join(masks)}</defs>" if masks else ""
    return f"<g{attrs}>{defs}{content}</g>"


def to_svg(layers: list[Layer], meta: dict, *, scale: float = 1, trim: bool = False) -> bytes:
    x, y, right, bottom = ink_box(layers) if trim else (0, 0, CANVAS_WIDTH, CANVAS_HEIGHT)
    w, h = right - x, bottom - y
    head = (f'<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" '
            f'xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" version="1.1" '
            f'width="{_num(w * scale)}" height="{_num(h * scale)}" viewBox="{x} {y} {w} {h}">\n'
            f"<title>{escape(meta.get('name', 'Underdraw asset'))}</title>\n")
    if meta.get("description"):
        head += f"<desc>{escape(meta['description'])}</desc>\n"
    head += f"<metadata>{escape(json.dumps(summary_meta(meta), ensure_ascii=False))}</metadata>\n"
    body = "\n".join(layer_svg(i, layer) for i, layer in enumerate(layers))
    return (head + body + "\n</svg>\n").encode("utf-8")


# ---------------------------------------------------------------- rasters
def layer_images(layers: list[Layer], scale: float) -> list[PILImage.Image]:
    return [render_layer(layer, scale) for layer in layers]


def flat(layers: list[Layer], images: list[PILImage.Image]) -> PILImage.Image:
    canvas = PILImage.new("RGBA", images[0].size if images else (CANVAS_WIDTH, CANVAS_HEIGHT), (0, 0, 0, 0))
    for layer, image in zip(layers, images):
        if layer.visible and (layer.strokes or layer.raster):
            canvas.alpha_composite(with_opacity(image.copy(), layer.opacity))
    return canvas


def to_png(layers: list[Layer], *, scale: float = 1, trim: bool = False) -> bytes:
    sheet = render_sheet(layers, scale)
    if trim:
        sheet = sheet.crop(tuple(round(v * scale) for v in ink_box(layers)))
    return png_bytes(sheet)


def _pascal(name: str) -> bytes:
    raw = name.encode("mac_roman", "replace")[:255]
    data = bytes([len(raw)]) + raw
    return data + b"\0" * (-len(data) % 4)


def _unicode_name(name: str) -> bytes:
    text = name.encode("utf-16-be")
    data = struct.pack(">I", len(name)) + text
    data += b"\0" * (-len(data) % 4)
    return b"8BIM" + b"luni" + struct.pack(">I", len(data)) + data


RUN = re.compile(rb"(.)\1{2,}", re.S)


def packbits(row: bytes) -> bytes:
    """PackBits RLE of one scanline: repeats of 3+ bytes become runs, the rest literals (the regex does the scanning)."""
    out = bytearray()

    def literal(chunk: bytes) -> None:
        for i in range(0, len(chunk), 128):
            piece = chunk[i:i + 128]
            out.append(len(piece) - 1)
            out.extend(piece)

    pos = 0
    for match in RUN.finditer(row):
        literal(row[pos:match.start()])
        length = match.end() - match.start()
        while length:
            n = min(length, 128)
            if n < 2:  # a lone leftover byte can't be a run
                literal(match.group(1))
            else:
                out.append((257 - n) & 0xFF)
                out.append(match.group(1)[0])
            length -= n
        pos = match.end()
    literal(row[pos:])
    return bytes(out)


def rle_planes(planes: list[bytes], width: int, height: int) -> tuple[bytes, list[bytes]]:
    """Row byte counts for every plane (in order), and each plane's packed rows."""
    counts, packed = b"", []
    for plane in planes:
        rows = [packbits(plane[y * width:(y + 1) * width]) for y in range(height)]
        counts += b"".join(struct.pack(">H", len(row)) for row in rows)
        packed.append(b"".join(rows))
    return counts, packed


def to_psd(layers: list[Layer], *, scale: float = 1) -> bytes:
    """A layered Photoshop document (version 1, 8-bit RGB, RLE channels; layer order bottom to top)."""
    images = layer_images(layers, scale)
    width, height = images[0].size
    records, channel_data = b"", b""
    for layer, image in zip(layers, images):
        box = image.getchannel("A").getbbox()
        records_planes: list[bytes] = []
        if box is None:
            top = left = bottom = right = 0
        else:
            left, top, right, bottom = box
            r, g, b, a = image.crop(box).split()
            for plane in (a, r, g, b):
                counts, (packed,) = rle_planes([plane.tobytes()], right - left, bottom - top)
                records_planes.append(counts + packed)
        records += struct.pack(">iiiiH", top, left, bottom, right, 4)
        for channel_id, plane in zip((-1, 0, 1, 2), records_planes or [b""] * 4):
            compression = 1 if plane else 0
            records += struct.pack(">hI", channel_id, 2 + len(plane))
            channel_data += struct.pack(">H", compression) + plane
        flags = 0x02 if not layer.visible else 0x00  # bit 1: hidden
        extra = struct.pack(">I", 0) + struct.pack(">I", 0) + _pascal(layer.name) + _unicode_name(layer.name)
        records += b"8BIMnorm" + struct.pack(">BBBB", round(layer.opacity * 255), 0, flags, 0)
        records += struct.pack(">I", len(extra)) + extra
    # A negative count: the merged image's first alpha channel is its transparency.
    layer_info = struct.pack(">h", -len(layers)) + records + channel_data
    layer_info += b"\0" * (len(layer_info) % 2)
    layer_section = struct.pack(">I", len(layer_info)) + layer_info + struct.pack(">I", 0)
    merged = flat(layers, images)
    # Photoshop stores the merged preview matted over white (readers un-matte it with the alpha channel).
    matted = PILImage.new("RGBA", merged.size, "white")
    matted.alpha_composite(merged)
    planes = [*matted.split()[:3], merged.getchannel("A")]
    counts, packed = rle_planes([plane.tobytes() for plane in planes], width, height)
    out = io.BytesIO()
    out.write(b"8BPS" + struct.pack(">H", 1) + b"\0" * 6 + struct.pack(">HIIHH", 4, height, width, 8, 3))
    out.write(struct.pack(">I", 0))  # color mode data
    out.write(struct.pack(">I", 0))  # image resources
    out.write(struct.pack(">I", len(layer_section)) + layer_section)
    out.write(struct.pack(">H", 1) + counts + b"".join(packed))
    return out.getvalue()


def to_ora(layers: list[Layer], *, scale: float = 1) -> bytes:
    images = layer_images(layers, scale)
    width, height = images[0].size
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as ora:
        ora.writestr(zipfile.ZipInfo("mimetype"), "image/openraster", compress_type=zipfile.ZIP_STORED)
        stack = []
        for i, (layer, image) in enumerate(zip(layers, images)):
            box = image.getchannel("A").getbbox() or (0, 0, 1, 1)
            src = f"data/layer{i + 1:02d}.png"
            ora.writestr(src, png_bytes(image.crop(box)))
            stack.append(f"<layer name={quoteattr(layer.name)} src={quoteattr(src)} x=\"{box[0]}\" y=\"{box[1]}\" "
                         f"opacity=\"{_num(layer.opacity)}\" visibility=\"{'visible' if layer.visible else 'hidden'}\"/>")
        ora.writestr("stack.xml", f'<?xml version="1.0" encoding="UTF-8"?>\n<image version="0.0.3" w="{width}" h="{height}">'
                     f"<stack>{''.join(reversed(stack))}</stack></image>\n")  # OpenRaster lists the top layer first
        merged = flat(layers, images)
        ora.writestr("mergedimage.png", png_bytes(merged))
        thumb = merged.copy()
        thumb.thumbnail((256, 256))
        ora.writestr("Thumbnails/thumbnail.png", png_bytes(thumb))
    return out.getvalue()


# ---------------------------------------------------------------- the pack
def summary_meta(meta: dict) -> dict:
    return {key: meta[key] for key in ("name", "type", "version", "tags", "source") if meta.get(key) not in (None, "", [])}


def metadata(layers: list[Layer], meta: dict, scale: float) -> dict:
    strokes = [stroke for layer in layers for stroke in layer.strokes if not stroke.erase]
    return {
        **{key: meta.get(key) for key in ("name", "type", "description", "tags", "version", "id") if meta.get(key) is not None},
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "exported_by": "Underdraw",
        "canvas": {"width": CANVAS_WIDTH, "height": CANVAS_HEIGHT, "scale": scale,
                   "pixels": [round(CANVAS_WIDTH * scale), round(CANVAS_HEIGHT * scale)]},
        "layers": [{"name": layer.name, "visible": layer.visible, "opacity": layer.opacity,
                    "strokes": sum(1 for s in layer.strokes if not s.erase), "ai_strokes": sum(1 for s in layer.strokes if s.ai and not s.erase)}
                   for layer in layers],
        "authorship": {"strokes": len(strokes), "by_hand": sum(1 for s in strokes if not s.ai and not s.kit),
                       "ai": sum(1 for s in strokes if s.ai), "kit": sum(1 for s in strokes if s.kit and not s.ai)},
        **({"stats": meta["stats"]} if meta.get("stats") else {}),
        **({"origin": meta["origin"]} if meta.get("origin") else {}),
        **({"history": meta["history"]} if meta.get("history") else {}),
    }


README = """{name}: exported from Underdraw

{base}.svg     Vector, one group per layer. Adobe Animate, Toon Boom Harmony, OpenToonz, Illustrator, Inkscape.
{base}.psd     Layered raster ({pixels}). Photoshop, Harmony, Animate, TVPaint, Clip Studio Paint, Krita, OpenToonz.
{base}.ora     OpenRaster layers. Krita, GIMP, MyPaint.
{base}.png     The visible drawing on transparency, full canvas (registration matches every Underdraw asset).
{base}-trimmed.png   The same, trimmed to the ink.
layers/        One transparent full-canvas PNG per layer (cut-out rigs, compositing, After Effects).
strokes.json   Underdraw's native layered strokes (points, pen pressure, drawing order, provenance).
metadata.json  Name, type, description, tags, version, art math, and who made which strokes.

Every canvas is {width} x {height} at scale {scale}. Strokes marked "ai" (class="ai" in the SVG) were drafted by AI
and accepted by the artist; everything else was drawn by hand.
"""


def to_zip(layers: list[Layer], meta: dict, *, scale: float = 1) -> bytes:
    base = slug(meta.get("name", "asset"))
    images = layer_images(layers, scale)
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as pack:
        pack.writestr(f"{base}.svg", to_svg(layers, meta, scale=scale))
        pack.writestr(f"{base}.psd", to_psd(layers, scale=scale))
        pack.writestr(f"{base}.ora", to_ora(layers, scale=scale))
        merged = flat(layers, images)
        pack.writestr(f"{base}.png", png_bytes(merged))
        pack.writestr(f"{base}-trimmed.png", png_bytes(merged.crop(tuple(round(v * scale) for v in ink_box(layers)))))
        for i, (layer, image) in enumerate(zip(layers, images)):
            pack.writestr(f"layers/{i + 1:02d}-{slug(layer.name)}.png", png_bytes(with_opacity(image, layer.opacity)))
        pack.writestr("strokes.json", json.dumps({"canvas": {"width": CANVAS_WIDTH, "height": CANVAS_HEIGHT},
                                                  "layers": [layer.model_dump(mode="json") for layer in layers]}))
        pack.writestr("metadata.json", json.dumps(metadata(layers, meta, scale), indent=2, ensure_ascii=False))
        pack.writestr("README.txt", README.format(name=meta.get("name", "Asset"), base=base, width=round(CANVAS_WIDTH * scale),
                                                  height=round(CANVAS_HEIGHT * scale), scale=scale,
                                                  pixels=f"{round(CANVAS_WIDTH * scale)} x {round(CANVAS_HEIGHT * scale)} px"))
    return out.getvalue()


def export(fmt: str, layers: list[Layer], meta: dict, *, scale: float = 1, trim: bool = False) -> tuple[bytes, str, str]:
    """(data, media type, file name) for one format."""
    if fmt not in FORMATS:
        raise ValueError(f"Export as one of: {', '.join(FORMATS)}.")
    if not 0.25 <= scale <= MAX_SCALE:
        raise ValueError(f"scale is 0.25 to {MAX_SCALE}.")
    if not layers:
        raise ValueError("Nothing to export.")
    if fmt == "svg":
        data = to_svg(layers, meta, scale=scale, trim=trim)
    elif fmt == "png":
        data = to_png(layers, scale=scale, trim=trim)
    elif fmt == "psd":
        data = to_psd(layers, scale=scale)
    elif fmt == "ora":
        data = to_ora(layers, scale=scale)
    else:
        data = to_zip(layers, meta, scale=scale)
    media, ext = FORMATS[fmt]
    suffix = f"-v{meta['version']}" if meta.get("version") else ""
    return data, media, f"{slug(meta.get('name', 'asset'))}{suffix}{'-trimmed' if trim and fmt in ('svg', 'png') else ''}.{ext}"
