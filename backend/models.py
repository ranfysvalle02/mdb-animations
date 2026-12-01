import re
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator

Unit = Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]
MAX_POINTS = 20000
MAX_STROKES = 1000
MAX_LAYERS = 12
MAX_TAGS = 12
MAX_EVENTS = 60
MAX_SPARKS = 24
HEX_COLOR = r"^#[0-9a-fA-F]{6}$"
UUID_PATTERN = r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
RASTER_ID = r"^[0-9a-f]{64}$"  # the SHA-256 of a layer's PNG: pixels are stored once, by content
IMPORT_FORMATS = ("psd", "ora", "png", "jpeg", "webp")
ASSET_TYPES = ("character", "prop", "environment", "fx", "other")
AssetType = Literal["character", "prop", "environment", "fx", "other"]
# Each asset is embedded by Voyage four ways (backend.assets.VIEWS): the whole of it, how it looks,
# what it means, and how it's tagged. A search can rank by any of them, or blend them.
PERSPECTIVES = ("whole", "look", "meaning", "tags")
Perspective = Literal["whole", "look", "meaning", "tags"]
MAX_QUERY_IMAGE = 3_000_000  # a reference picture as a data URL; the studio downsizes it before sending
TAG_PATTERN = re.compile(r"^[a-z0-9][a-z0-9 -]{0,29}$")


def normalize_tag(value: str) -> str:
    tag = " ".join(value.lower().split())
    if not TAG_PATTERN.match(tag):
        raise ValueError("Tags are 1-30 letters, numbers, spaces, or hyphens.")
    return tag


def clean_tags(values: list[str]) -> list[str]:
    """Normalize, drop invalid entries, and dedupe (for model-generated tags)."""
    tags: list[str] = []
    for value in values:
        try:
            tag = normalize_tag(value)
        except ValueError:
            continue
        if tag not in tags:
            tags.append(tag)
    return tags[:MAX_TAGS]


Tag = Annotated[str, AfterValidator(normalize_tag)]


class Point(BaseModel):
    model_config = ConfigDict(extra="forbid")
    x: Unit
    y: Unit
    pressure: Unit = 0.5


class Stroke(BaseModel):
    """Freehand ink, a shape outline (optionally filled), or an eraser pass within its layer."""
    model_config = ConfigDict(extra="forbid")
    color: str = Field(pattern=HEX_COLOR)
    width: float = Field(ge=1, le=40, allow_inf_nan=False)
    points: list[Point] = Field(min_length=1, max_length=MAX_POINTS)
    erase: bool = False
    fill: str | None = Field(default=None, pattern=HEX_COLOR)
    # Provenance: AI-made strokes stay marked after the artist accepts them, so a breakdown can
    # always say how much of a drawing is the artist's hand. Hand strokes carry no flag at all.
    ai: bool = Field(default=False, exclude_if=lambda value: not value)
    kit: bool = Field(default=False, exclude_if=lambda value: not value)  # came with a starter kit
    # Process: drawing order across layers (for replay) and how long the stroke took to draw.
    seq: int | None = Field(default=None, ge=0, le=10_000_000, exclude_if=lambda value: value is None)
    ms: int | None = Field(default=None, ge=0, le=3_600_000, exclude_if=lambda value: value is None)

    @model_validator(mode="after")
    def erasers_do_not_fill(self) -> "Stroke":
        if self.erase and self.fill:
            raise ValueError("An eraser stroke cannot have a fill.")
        return self


class AssetLink(BaseModel):
    """A layer placed from a library asset: which asset, and which version was placed."""
    model_config = ConfigDict(extra="forbid")
    asset_id: str = Field(pattern=UUID_PATTERN)
    version: int = Field(ge=1, le=100_000)


class RasterRef(BaseModel):
    """Pixels from an imported PSD/ORA/PNG layer, Photo sketch, or Magic Extract cutout, placed on the canvas in normalized units."""
    model_config = ConfigDict(extra="forbid")
    id: str = Field(pattern=RASTER_ID)
    x: float = Field(ge=-4, le=4, allow_inf_nan=False)
    y: float = Field(ge=-4, le=4, allow_inf_nan=False)
    w: float = Field(gt=0, le=8, allow_inf_nan=False)
    h: float = Field(gt=0, le=8, allow_inf_nan=False)


class Layer(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(default="Layer 1", min_length=1, max_length=40)
    visible: bool = True
    opacity: Unit = 1.0
    strokes: list[Stroke] = Field(default_factory=list, max_length=MAX_STROKES)
    # Only placed layers carry a link; plain layers stay exactly as they were before assets existed.
    asset: AssetLink | None = Field(default=None, exclude_if=lambda value: value is None)
    # Imported layers keep their pixels exactly as painted; strokes drawn here in Underdraw go on top (erasers cut both).
    raster: RasterRef | None = Field(default=None, exclude_if=lambda value: value is None)

    @property
    def inked(self) -> bool:
        return self.raster is not None or any(not stroke.erase for stroke in self.strokes)


def upgrade_legacy(data: object) -> object:
    """Drawings saved before layers had a flat ``strokes`` list: that becomes one layer."""
    if isinstance(data, dict) and "strokes" in data and "layers" not in data:
        data = dict(data)
        data["layers"] = [{"name": "Layer 1", "strokes": data.pop("strokes")}]
    return data


def check_layers(layers: list[Layer], *, require_ink: bool) -> None:
    strokes = [stroke for layer in layers for stroke in layer.strokes]
    if len(strokes) > MAX_STROKES:
        raise ValueError("A drawing may contain at most 1,000 strokes and shapes.")
    if sum(len(stroke.points) for stroke in strokes) > MAX_POINTS:
        raise ValueError("A drawing may contain at most 20,000 points.")
    if require_ink and not any(layer.visible and layer.inked for layer in layers):
        raise ValueError("Draw something on a visible layer first.")


class HistoryEvent(BaseModel):
    """One line of the audit trail: who did what (the artist, the AI at the artist's request, or the studio)."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    at: str = Field(min_length=10, max_length=40)
    by: Literal["artist", "ai", "studio"]
    action: str = Field(min_length=1, max_length=40)
    detail: str = Field(default="", max_length=240)


History = Annotated[list[HistoryEvent], Field(default_factory=list, max_length=MAX_EVENTS)]


class Origin(BaseModel):
    """Where an asset came from when it isn't drawn from scratch: an AI variation of another asset."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    kind: Literal["variation"] = "variation"
    asset_id: str = Field(pattern=UUID_PATTERN)
    version: int = Field(ge=1, le=100_000)
    brief: str = Field(default="", max_length=200)
    kept: int = Field(default=0, ge=0, le=MAX_STROKES)
    added: int = Field(default=0, ge=0, le=MAX_STROKES)


class ImportSource(BaseModel):
    """Where an imported asset came from: re-importing the same file makes its next version."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    file: str = Field(min_length=1, max_length=200)
    format: Literal["psd", "ora", "png", "jpeg", "webp"]
    width: int = Field(ge=1, le=100_000)
    height: int = Field(ge=1, le=100_000)
    layers: int = Field(ge=1, le=10_000)


class Asset(BaseModel):
    """A reusable character, prop, or environment drawing."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=80)
    type: AssetType = "prop"
    description: str = Field(default="", max_length=2000)
    layers: list[Layer] = Field(min_length=1, max_length=MAX_LAYERS)
    tags: list[Tag] = Field(default_factory=list, max_length=MAX_TAGS)
    origin: Origin | None = None
    history: History  # new events since the last save; the server appends them to the stored trail
    # AI sparks the artist kept while making this version (an idea, references, moments): linked to the asset on save.
    sparks: list[Annotated[str, Field(pattern=UUID_PATTERN)]] = Field(default_factory=list, max_length=MAX_SPARKS)
    source: ImportSource | None = Field(default=None, exclude_if=lambda value: value is None)

    @model_validator(mode="after")
    def limits(self) -> "Asset":
        check_layers(self.layers, require_ink=True)
        if any(layer.asset for layer in self.layers):
            raise ValueError("Assets can't contain placed assets yet; flatten it into a drawing first.")
        self.tags = list(dict.fromkeys(self.tags))
        return self


class IdeaRequest(BaseModel):
    """AI Spark: artist's block? One fresh prompt, grounded in the canvas and the library, never repeating ``avoid``."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    title: str = Field(default="", max_length=120)
    layers: list[Layer] = Field(default_factory=list, max_length=MAX_LAYERS)
    seed: str = Field(default="", max_length=300)  # a pattern Voyage found ("an environment for the beach set")
    avoid: list[Annotated[str, Field(max_length=200)]] = Field(default_factory=list, max_length=12)

    @model_validator(mode="after")
    def limits(self) -> "IdeaRequest":
        check_layers(self.layers, require_ink=False)
        return self


class ReferenceRequest(BaseModel):
    """AI Reference: a part the artist needs (a left fist, a paw from behind), drawn in the style of their layer."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    prompt: str = Field(min_length=2, max_length=120)
    title: str = Field(default="", max_length=120)
    target: int = Field(ge=0, lt=MAX_LAYERS)
    layers: list[Layer] = Field(min_length=1, max_length=MAX_LAYERS)

    @model_validator(mode="after")
    def limits(self) -> "ReferenceRequest":
        check_layers(self.layers, require_ink=True)
        if self.target >= len(self.layers):
            raise ValueError("Pick a layer that exists.")
        if not self.layers[self.target].inked:
            raise ValueError("That layer has no ink to match the style of.")
        return self


class MomentRequest(BaseModel):
    """AI Moment: the artist's drawing, untouched, dropped into an AI backdrop or situation."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    prompt: str = Field(min_length=3, max_length=200)
    title: str = Field(default="", max_length=120)
    layers: list[Layer] = Field(min_length=1, max_length=MAX_LAYERS)

    @model_validator(mode="after")
    def limits(self) -> "MomentRequest":
        check_layers(self.layers, require_ink=True)
        return self


RefineMode = Literal["strokes", "sculpt"]


class RefineRequest(BaseModel):
    """Refine one layer by editing the artist's strokes (or visually sculpting a preview): nothing changes until kept."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    prompt: str = Field(min_length=3, max_length=300)
    title: str = Field(default="", max_length=120)
    target: int = Field(ge=0, lt=MAX_LAYERS)
    layers: list[Layer] = Field(min_length=1, max_length=MAX_LAYERS)
    mode: RefineMode = "strokes"

    @model_validator(mode="after")
    def limits(self) -> "RefineRequest":
        check_layers(self.layers, require_ink=True)
        if self.target >= len(self.layers):
            raise ValueError("Pick a layer that exists.")
        layer = self.layers[self.target]
        if self.mode == "sculpt":
            if not layer.inked:
                raise ValueError("That layer has no ink to refine.")
        elif not any(not stroke.erase for stroke in layer.strokes):
            raise ValueError("That layer has no strokes to refine (imported pixels stay exactly as painted).")
        return self


class SketchRequest(BaseModel):
    """Ask AI for a blue-pencil starting layer; the artist accepts, edits, and draws over it."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    prompt: str = Field(min_length=3, max_length=200)
    title: str = Field(default="", max_length=120)
    layers: list[Layer] = Field(default_factory=list, max_length=MAX_LAYERS)

    @model_validator(mode="after")
    def limits(self) -> "SketchRequest":
        check_layers(self.layers, require_ink=False)
        return self


class LayersRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    layers: list[Layer] = Field(min_length=1, max_length=MAX_LAYERS)

    @model_validator(mode="after")
    def limits(self) -> "LayersRequest":
        check_layers(self.layers, require_ink=True)
        return self


class VariationPlanRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    goal: str = Field(min_length=3, max_length=200)
    count: int = Field(default=6, ge=1, le=9)


class VariationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    brief: str = Field(min_length=3, max_length=200)


class TagRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    title: str = Field(default="", max_length=120)
    description: str = Field(default="", max_length=2000)
    layers: list[Layer] = Field(min_length=1, max_length=MAX_LAYERS)

    _legacy = model_validator(mode="before")(upgrade_legacy)

    @model_validator(mode="after")
    def limits(self) -> "TagRequest":
        check_layers(self.layers, require_ink=True)
        return self


class AssetSearch(BaseModel):
    """One query, every perspective: words, a sketch, a reference picture (any mix: Voyage embeds them as one
    interleaved input), or an existing asset, whose stored vectors are the query (no new embedding)."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    text: str = Field(default="", max_length=500)
    layers: list[Layer] = Field(default_factory=list, max_length=MAX_LAYERS)
    image: str = Field(default="", max_length=MAX_QUERY_IMAGE, pattern=r"^(|data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+)$")
    asset_id: str | None = Field(default=None, pattern=UUID_PATTERN)
    type: AssetType | None = None
    hand_min: float | None = Field(default=None, ge=0, le=1)  # art math as vector filters, applied before ranking
    color: str | None = Field(default=None, max_length=10)
    limit: int = Field(default=12, ge=1, le=24)

    @model_validator(mode="after")
    def one_query(self) -> "AssetSearch":
        check_layers(self.layers, require_ink=False)
        sketch = any(layer.visible and layer.inked for layer in self.layers)
        if self.layers and not sketch:
            raise ValueError("The sketch has no visible ink to search with.")
        if self.asset_id and (self.text or self.layers or self.image):
            raise ValueError("Search by an asset on its own (its stored vectors are the query).")
        if not (self.asset_id or self.text or sketch or self.image):
            raise ValueError("Search with words, a sketch, a picture, or an asset.")
        return self


class AssetMetadataUpdate(BaseModel):
    """Quick-organize metadata (name, type, description, tags) without redrawing or bumping art versions."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str | None = Field(default=None, min_length=1, max_length=80)
    type: AssetType | None = None
    description: str | None = Field(default=None, max_length=2000)
    tags: list[Tag] | None = Field(default=None, max_length=MAX_TAGS)

    @model_validator(mode="after")
    def has_changes(self) -> "AssetMetadataUpdate":
        if self.name is None and self.type is None and self.description is None and self.tags is None:
            raise ValueError("Specify at least one field to update.")
        if self.tags is not None:
            self.tags = list(dict.fromkeys(self.tags))
        return self


class BulkDeleteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ids: list[Annotated[str, Field(pattern=UUID_PATTERN)]] = Field(min_length=1, max_length=100)


class BulkOrganizeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    ids: list[Annotated[str, Field(pattern=UUID_PATTERN)]] = Field(min_length=1, max_length=100)
    type: AssetType | None = None
    add_tags: list[Tag] = Field(default_factory=list, max_length=MAX_TAGS)

    @model_validator(mode="after")
    def has_changes(self) -> "BulkOrganizeRequest":
        if self.type is None and not self.add_tags:
            raise ValueError("Pick a type or add at least one tag.")
        self.add_tags = list(dict.fromkeys(self.add_tags))
        return self


class PhotoSketchRequest(BaseModel):
    """Turn an uploaded picture into a monochrome pencil-sketch raster layer (local filter or AI)."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    image: str = Field(min_length=24, max_length=MAX_QUERY_IMAGE, pattern=r"^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$")
    name: str = Field(default="Photo sketch", max_length=60)
    mode: Literal["filter", "ai"] = "filter"
    strength: float = Field(default=1.0, ge=0.4, le=2.0, allow_inf_nan=False)


class RasterUploadRequest(BaseModel):
    """Persist a client-extracted cutout PNG (e.g. MediaPipe Interactive Segmenter) as an owner-scoped raster."""
    model_config = ConfigDict(extra="forbid")
    image: str = Field(min_length=24, max_length=MAX_QUERY_IMAGE, pattern=r"^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$")


class CatalogImportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    slugs: list[Annotated[str, Field(min_length=1, max_length=60, pattern=r"^[a-z0-9-]+$")]] = Field(default_factory=list, max_length=30)
    all: bool = False

    @model_validator(mode="after")
    def pick_some(self) -> "CatalogImportRequest":
        if not self.all and not self.slugs:
            raise ValueError("Pick at least one starter asset to import, or set all=true.")
        return self

