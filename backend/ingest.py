"""Ingest: the artist's own files, from the tools they already use, with every layer's pixels exactly as painted.

- **PSD**: Photoshop, and what Procreate (Share → PSD), Clip Studio Paint, Krita, and Affinity export. Top-level layers
  come in by name, opacity, and visibility; a group comes in as one layer (its children composited, the way it looks).
- **ORA**: OpenRaster, from Krita, GIMP, and MyPaint.
- **PNG, JPEG, WebP**: one layer.

Nothing is traced or redrawn: Underdraw keeps the pixels and places them on its shared canvas, where the artist can draw
over them, ask AI for a spark, a reference, or a moment, and find them again from every perspective.
"""

import io
import zipfile
from dataclasses import dataclass
from pathlib import PurePosixPath
from xml.etree import ElementTree

from PIL import Image as PILImage, ImageDraw, ImageFilter, ImageOps, UnidentifiedImageError
import numpy as np

MAX_FILE = 80 * 1024 * 1024
MAX_DOC_PIXELS = 150_000_000
MAX_SIDE = 2048  # stored pixels: plenty for a 4x export of the 1000x650 canvas
MAX_IMPORTED_LAYERS = 10  # leaves room on the 12-layer stack to draw on top


class IngestError(ValueError):
    """The file can't be brought in (unknown format, damaged, too big, or empty)."""


@dataclass
class FileLayer:
    name: str
    image: PILImage.Image  # RGBA, trimmed to its pixels
    left: int  # in (downscaled) document pixels
    top: int
    visible: bool = True
    opacity: float = 1.0


@dataclass
class Parsed:
    format: str
    width: int  # the document as painted
    height: int
    layers: list[FileLayer]  # bottom to top
    file_layers: int  # how many the file had, before groups and merges
    doc_scale: float = 1.0  # stored pixels per document pixel

    @property
    def stored_size(self) -> tuple[int, int]:
        return max(1, round(self.width * self.doc_scale)), max(1, round(self.height * self.doc_scale))


def sniff(data: bytes, filename: str) -> str:
    suffix = PurePosixPath(filename.lower()).suffix
    if suffix == ".procreate":
        raise IngestError("In Procreate, use Share → PSD, then bring in the .psd: every layer comes along.")
    if suffix in (".kra", ".clip", ".sai", ".tvpp", ".fla", ".xdts"):
        raise IngestError("Export it as PSD (or OpenRaster) from that app, then bring that in: every layer comes along.")
    if data[:4] == b"8BPS":
        return "psd"
    if data[:2] == b"PK":
        return "ora"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if data[:3] == b"\xff\xd8\xff":
        return "jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    raise IngestError("Underdraw brings in PSD, OpenRaster (.ora), PNG, JPEG, and WebP files.")


def trimmed(image: PILImage.Image, left: int = 0, top: int = 0) -> tuple[PILImage.Image, int, int] | None:
    image = image.convert("RGBA")
    box = image.getchannel("A").getbbox()
    if box is None:
        return None
    return image.crop(box), left + box[0], top + box[1]


def read_psd(data: bytes) -> tuple[int, int, list[FileLayer], int]:
    from psd_tools import PSDImage

    try:
        psd = PSDImage.open(io.BytesIO(data))
    except Exception as exc:  # psd-tools raises a mix of struct, value, and IO errors on damaged files
        raise IngestError("That PSD couldn't be read. Try saving it again from your app.") from exc
    if psd.width * psd.height > MAX_DOC_PIXELS:
        raise IngestError("That document is too large to bring in.")
    out, total = [], 0
    for layer in psd:  # top level, bottom to top
        total += len(list(layer.descendants())) + 1 if layer.is_group() else 1
        try:
            # A hidden layer still comes in (hidden): render it as if shown; inside a group, hidden children stay out.
            pixels = layer.composite(layer_filter=lambda node, top=layer: node is top or node.visible)
        except Exception:  # an effect or a vector feature psd-tools can't render: fall back to its raw pixels
            pixels = layer.topil()
        if pixels is None:
            continue
        cut = trimmed(pixels, layer.left, layer.top)
        if cut:
            image, left, top = cut
            out.append(FileLayer(layer.name or "Layer", image, left, top, bool(layer.visible), layer.opacity / 255))
    if not out:  # a flat PSD: its composite is the art
        cut = trimmed(psd.composite())
        if cut:
            out.append(FileLayer("Artwork", *cut))
    return psd.width, psd.height, out, max(total, 1)


def read_ora(data: bytes) -> tuple[int, int, list[FileLayer], int]:
    try:
        bundle = zipfile.ZipFile(io.BytesIO(data))
        stack = ElementTree.fromstring(bundle.read("stack.xml"))
    except (zipfile.BadZipFile, KeyError, ElementTree.ParseError) as exc:
        raise IngestError("That file isn't an OpenRaster (.ora) image.") from exc
    width, height = int(stack.get("w", 0)), int(stack.get("h", 0))
    if width < 1 or height < 1 or width * height > MAX_DOC_PIXELS:
        raise IngestError("That OpenRaster file has no usable size.")
    out = []
    for node in reversed(list(stack.iter("layer"))):  # stack.xml lists the top layer first
        try:
            pixels = PILImage.open(io.BytesIO(bundle.read(node.get("src", ""))))
            pixels.load()
        except (KeyError, UnidentifiedImageError, OSError):
            continue
        cut = trimmed(pixels, int(float(node.get("x", 0))), int(float(node.get("y", 0))))
        if cut:
            out.append(FileLayer(node.get("name") or "Layer", *cut, visible=node.get("visibility", "visible") != "hidden",
                                 opacity=min(1.0, max(0.0, float(node.get("opacity", 1))))))
    return width, height, out, max(len(out), 1)


def read_flat(data: bytes, name: str) -> tuple[int, int, list[FileLayer], int]:
    try:
        picture = ImageOps.exif_transpose(PILImage.open(io.BytesIO(data)))
        picture.load()
    except (UnidentifiedImageError, OSError) as exc:
        raise IngestError("That picture couldn't be read.") from exc
    if picture.width * picture.height > MAX_DOC_PIXELS:
        raise IngestError("That picture is too large to bring in.")
    cut = trimmed(picture)
    return picture.width, picture.height, [FileLayer(name, *cut)] if cut else [], 1


def merged(layers: list[FileLayer], size: tuple[int, int], name: str) -> FileLayer | None:
    sheet = PILImage.new("RGBA", size, (0, 0, 0, 0))
    for layer in layers:
        if not layer.visible:
            continue
        image = layer.image
        if layer.opacity < 1:
            image = image.copy()
            image.putalpha(image.getchannel("A").point(lambda value: round(value * layer.opacity)))
        sheet.alpha_composite(image, dest=(max(0, layer.left), max(0, layer.top)),
                              source=(max(0, -layer.left), max(0, -layer.top)))
    cut = trimmed(sheet)
    return FileLayer(name, *cut) if cut else None


def read(filename: str, data: bytes) -> Parsed:
    """A file, bottom layer first, with its pixels downscaled (only if huge) and too many layers merged from the bottom."""
    if not data:
        raise IngestError("That file is empty.")
    if len(data) > MAX_FILE:
        raise IngestError(f"That file is over {MAX_FILE // (1024 * 1024)} MB.")
    fmt = sniff(data, filename)
    stem = PurePosixPath(filename).stem[:40] or "Artwork"
    width, height, layers, total = (read_psd(data) if fmt == "psd" else read_ora(data) if fmt == "ora"
                                    else read_flat(data, stem))
    if not layers:
        raise IngestError("That file has no visible pixels to bring in.")
    scale = min(1.0, MAX_SIDE / max(width, height))
    if scale < 1:
        for layer in layers:
            layer.image = layer.image.resize((max(1, round(layer.image.width * scale)), max(1, round(layer.image.height * scale))),
                                             PILImage.LANCZOS)
            layer.left, layer.top = round(layer.left * scale), round(layer.top * scale)
    parsed = Parsed(fmt, width, height, layers, total, scale)
    if len(layers) > MAX_IMPORTED_LAYERS:
        extra = len(layers) - MAX_IMPORTED_LAYERS + 1
        base = merged(layers[:extra], parsed.stored_size, f"Merged ({extra} layers)")
        parsed.layers = ([base] if base else []) + layers[extra:]
    for layer in parsed.layers:
        layer.name = " ".join(layer.name.split())[:40] or "Layer"
    return parsed


def white_paper_to_alpha(picture: PILImage.Image, strength: float = 1.0) -> PILImage.Image:
    """Convert a monochrome drawing on white paper into crisp graphite ink on transparent alpha."""
    gray = np.asarray(picture.convert("L"), dtype=np.float32)
    darkness = np.clip((246.0 - gray) / 246.0, 0.0, 1.0)
    darkness = np.where(darkness < 0.04, 0.0, np.power(darkness, 1.0 / max(0.4, strength)))
    alpha = np.clip(darkness * 255.0, 0.0, 255.0).astype(np.uint8)
    rgba = np.zeros((gray.shape[0], gray.shape[1], 4), dtype=np.uint8)
    rgba[..., 0] = 24
    rgba[..., 1] = 34
    rgba[..., 2] = 30
    rgba[..., 3] = alpha
    return PILImage.fromarray(rgba)


def pencil_sketch(picture: PILImage.Image, strength: float = 1.0) -> PILImage.Image:
    """Dodge-blend grayscale pencil sketch filter producing dark graphite strokes on transparent alpha."""
    rgb = picture.convert("RGBA")
    paper = PILImage.new("RGBA", rgb.size, "white")
    paper.alpha_composite(rgb)
    gray_img = paper.convert("L")
    radius = max(5, round(min(gray_img.size) * 0.022))
    inv_blur = ImageOps.invert(gray_img).filter(ImageFilter.GaussianBlur(radius=radius))
    gray = np.asarray(gray_img, dtype=np.float32)
    blur = np.asarray(inv_blur, dtype=np.float32)
    dodge = np.clip(gray * 255.0 / np.maximum(1.0, 255.0 - blur), 0.0, 255.0)
    darkness = np.clip((250.0 - dodge) / 250.0, 0.0, 1.0)
    darkness = np.where(darkness < 0.045, 0.0, np.clip(np.power(darkness, 0.72 / max(0.4, strength)) * (1.15 * strength), 0.0, 1.0))
    alpha = np.clip(darkness * 255.0, 0.0, 255.0).astype(np.uint8)
    rgba = np.zeros((gray.shape[0], gray.shape[1], 4), dtype=np.uint8)
    rgba[..., 0] = 24
    rgba[..., 1] = 34
    rgba[..., 2] = 30
    rgba[..., 3] = alpha
    return PILImage.fromarray(rgba)


def paper_to_rgba(picture: PILImage.Image) -> PILImage.Image:
    """Turn pure white exterior paper into transparency while keeping colored ink and enclosed white fills opaque."""
    rgb_img = picture.convert("RGB")
    w, h = rgb_img.size
    rgb = np.asarray(rgb_img, dtype=np.float32)
    min_c = rgb.min(axis=2)
    chroma = rgb.max(axis=2) - min_c
    # Barrier of ink/color pixels; MaxFilter(3) bridges tiny 1px gaps so enclosed white eyes/fills stay opaque.
    ink_mask = np.where((min_c < 238.0) | (chroma > 22.0), 255, 0).astype(np.uint8)
    wall = PILImage.fromarray(ink_mask).filter(ImageFilter.MaxFilter(3))
    for x in range(0, w, max(1, w // 32)):
        if wall.getpixel((x, 0)) == 0:
            ImageDraw.floodfill(wall, (x, 0), 128)
        if wall.getpixel((x, h - 1)) == 0:
            ImageDraw.floodfill(wall, (x, h - 1), 128)
    for y in range(0, h, max(1, h // 24)):
        if wall.getpixel((0, y)) == 0:
            ImageDraw.floodfill(wall, (0, y), 128)
        if wall.getpixel((w - 1, y)) == 0:
            ImageDraw.floodfill(wall, (w - 1, y), 128)
    for corner in ((0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)):
        if wall.getpixel(corner) == 0:
            ImageDraw.floodfill(wall, corner, 128)
    bg_img = wall.point(lambda v: 255 if v == 128 else 0)
    bg = np.asarray(bg_img) > 0
    fringe = np.asarray(bg_img.filter(ImageFilter.MaxFilter(5))) > 0

    ink_strength = np.maximum((250.0 - min_c) / 38.0, chroma / 26.0)
    edge_alpha = np.clip(ink_strength, 0.0, 1.0)
    edge_alpha = np.where(bg & (min_c >= 245.0) & (chroma <= 12.0), 0.0, edge_alpha)
    alpha_f = np.where(fringe, edge_alpha, 1.0)

    # Un-premultiply paper white along anti-aliased edges so lines never carry a white halo.
    safe_a = np.maximum(alpha_f[..., None], 0.06)
    unpremult = np.clip((rgb - 255.0 * (1.0 - alpha_f[..., None])) / safe_a, 0.0, 255.0)
    clean_rgb = np.where((alpha_f[..., None] > 0.02) & (alpha_f[..., None] < 0.99), unpremult, rgb)

    rgba = np.zeros((h, w, 4), dtype=np.uint8)
    rgba[..., :3] = np.round(clean_rgb).astype(np.uint8)
    rgba[..., 3] = np.round(alpha_f * 255.0).astype(np.uint8)
    return PILImage.fromarray(rgba)

