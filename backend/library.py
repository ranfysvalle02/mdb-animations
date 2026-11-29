import copy
import io
import os
from contextvars import ContextVar

from cinematlas.core import Atlas
from PIL import Image as PILImage, ImageDraw
from pymongo import MongoClient

from backend.models import Layer

CANVAS_WIDTH = 1000
CANVAS_HEIGHT = 650


class LibraryError(Exception):
    pass


# Imported pixel layers are stored once per owner, by content hash. Renderers ask for them through this owner-bound
# source, which the API sets for each request, so a render can only ever see its own owner's pixels.
RASTERS: ContextVar = ContextVar("rasters", default=None)


def raster_pixels(raster_id: str) -> PILImage.Image | None:
    fetch = RASTERS.get()
    return fetch(raster_id) if fetch else None


def render_layer(layer: Layer, scale: float = 1) -> PILImage.Image:
    """One layer (its imported pixels, then its strokes) on a transparent sheet, ignoring its visibility and opacity
    (exports keep those as layer properties). ``scale`` renders bigger for print and export; 1 matches the browser exactly."""
    width, height = round(CANVAS_WIDTH * scale), round(CANVAS_HEIGHT * scale)
    sheet = PILImage.new("RGBA", (width, height), (0, 0, 0, 0))
    if layer.raster is not None:
        picture = raster_pixels(layer.raster.id)
        if picture is not None:
            box = layer.raster
            size = (max(1, round(box.w * width)), max(1, round(box.h * height)))
            # Pixels first, on the empty sheet (a plain paste is exact there); strokes and erasers go on top.
            sheet.paste(picture.convert("RGBA").resize(size, PILImage.LANCZOS), (round(box.x * width), round(box.y * height)))
    pen = ImageDraw.Draw(sheet)
    for stroke in layer.strokes:
        # ImageDraw replaces pixels, so transparent ink erases within this layer only.
        color = (0, 0, 0, 0) if stroke.erase else stroke.color
        pixels = [(point.x * width, point.y * height) for point in stroke.points]
        if stroke.fill and len(pixels) > 2:
            pen.polygon(pixels, fill=stroke.fill)
        previous = None
        for point, (x, y) in zip(stroke.points, pixels):
            size = max(1, round(stroke.width * (0.25 + point.pressure) * scale))
            if previous is not None:
                pen.line([previous, (x, y)], fill=color, width=size)
            radius = size / 2
            pen.ellipse((x - radius, y - radius, x + radius, y + radius), fill=color)
            previous = (x, y)
    return sheet


def with_opacity(sheet: PILImage.Image, opacity: float) -> PILImage.Image:
    if opacity < 1:
        sheet.putalpha(sheet.getchannel("A").point(lambda value: round(value * opacity)))
    return sheet


def render_sheet(layers: list[Layer], scale: float = 1) -> PILImage.Image:
    """Composite visible layers bottom-up onto a transparent sheet, matching the browser renderer."""
    canvas = PILImage.new("RGBA", (round(CANVAS_WIDTH * scale), round(CANVAS_HEIGHT * scale)), (0, 0, 0, 0))
    for layer in layers:
        if layer.visible and (layer.strokes or layer.raster):
            canvas.alpha_composite(with_opacity(render_layer(layer, scale), layer.opacity))
    return canvas


def on_paper(sheet: PILImage.Image) -> PILImage.Image:
    paper = PILImage.new("RGBA", sheet.size, "white")
    paper.alpha_composite(sheet)
    return paper.convert("RGB")


def render_image(layers: list[Layer]) -> PILImage.Image:
    return on_paper(render_sheet(layers))


def ink_crop(layers: list[Layer], *, pad: float = 0.08, min_side: int = 24) -> tuple[PILImage.Image, dict] | None:
    """The visible ink of ``layers``, tightly cropped on white, plus its normalized bounding box.

    Assets and search sketches are cropped the same way so a redrawn asset compares like with like,
    independent of where it sits on the canvas or how big it was drawn.
    """
    sheet = render_sheet(layers)
    bbox = sheet.getchannel("A").getbbox()
    if bbox is None:
        return None
    left, top, right, bottom = bbox
    margin = round(pad * max(right - left, bottom - top))
    grow_x = max(margin, (min_side - (right - left)) // 2 + 1)
    grow_y = max(margin, (min_side - (bottom - top)) // 2 + 1)
    left, top = max(0, left - grow_x), max(0, top - grow_y)
    right, bottom = min(CANVAS_WIDTH, right + grow_x), min(CANVAS_HEIGHT, bottom + grow_y)
    box = {"x": left / CANVAS_WIDTH, "y": top / CANVAS_HEIGHT,
           "w": (right - left) / CANVAS_WIDTH, "h": (bottom - top) / CANVAS_HEIGHT}
    return on_paper(sheet.crop((left, top, right, bottom))), box


def png_bytes(image: PILImage.Image) -> bytes:
    output = io.BytesIO()
    image.save(output, format="PNG")
    return output.getvalue()


class Scoped:
    """One owner's view of shared collections. Every read, write, and vector search carries ``owner``.

    The app object is unscoped and refuses data access; each request gets a cheap scoped copy.
    """

    owner: str | None = None

    def scoped(self, owner: str):
        if not owner:
            raise LibraryError("An owner is required.")
        view = copy.copy(self)
        view.owner = owner
        return view

    def q(self, where: dict | None = None) -> dict:
        if not self.owner:
            raise LibraryError("Unscoped data access refused: sign in first.")
        return {**(where or {}), "owner": self.owner}


class Library(Scoped):
    """The connection: one Mongo client and one Cinematlas Atlas (Voyage embeddings), shared by every store."""

    def __init__(self) -> None:
        uri = os.environ.get("MONGODB_URI")
        key = os.environ.get("VOYAGE_API_KEY")
        if not uri or not key:
            raise LibraryError("Set MONGODB_URI and VOYAGE_API_KEY before starting the API.")
        database = os.environ.get("MONGODB_DB", "animation_studio")
        if "://" in database:  # an easy paste to make, and a confusing one to debug
            raise LibraryError("MONGODB_DB is a database name. Put the connection string in MONGODB_URI.")
        self.client = MongoClient(
            uri, appname="animation-studio", serverSelectionTimeoutMS=10000,
            connectTimeoutMS=10000, socketTimeoutMS=60000,
        )
        self.database = self.client[database]
        self.atlas = Atlas(
            mongo_client=self.client, voyage_api_key=key,
            db=database,
            model="voyage-multimodal-3.5", rerank_model=None,
        )

    def close(self) -> None:
        self.client.close()

    def ready(self) -> bool:
        self.client.admin.command("ping")
        return True
