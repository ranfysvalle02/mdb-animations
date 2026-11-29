"""Assets: reusable drawings (characters, props, environments...), versioned, and searchable four ways.

Every asset is embedded by Voyage AI (``voyage-multimodal-3.5``) into one shared space, through Cinematlas:

- ``whole``: the picture and its words embedded *together*, as one interleaved input (the default view);
- ``look``: the picture alone: shape, line, color, composition;
- ``meaning``: the words alone: its name, type, and description;
- ``tags``: its tags alone.

That's ``late=True`` in Cinematlas: a joint vector plus one vector per part. Because every view lives in the
same space, any query (words, a sketch, a reference picture, or a mix) is embedded once and ranked by every
view; a sketch can find an asset by what it *means*, and words can find one by how it *looks*. An existing
asset can be the query too: its stored vectors are reused, view for view, so "more like this" costs nothing.

The same stored vectors, compared across the whole library, find patterns (backend.patterns): twins, look-alikes
that mean different things, one idea drawn two ways, and themes with gaps. Each asset also keeps its sparks: the AI
ideas, references, and moments the artist kept while making it.
"""

import base64
import hashlib
import io
import re
import threading
import time
from collections import Counter, OrderedDict
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from bson.binary import Binary
from cinematlas.core import Image, Text
from PIL import Image as PILImage
from cinematlas.core.collection import VECTOR_PATH, part_path

from backend import patterns
from backend.art import COLOR_FAMILIES, art_stats
from backend.ingest import Parsed
from backend.library import CANVAS_HEIGHT, CANVAS_WIDTH, Library, LibraryError, Scoped, ink_crop, png_bytes, render_image
from backend.models import MAX_TAGS, PERSPECTIVES, Asset, AssetMetadataUpdate, Layer, RasterRef, upgrade_legacy

MAX_TRAIL = 300  # stored audit-trail events per asset (oldest dropped first)
SIMILAR_ASSETS = 6
# Keep hits close to each view's best: a fixed top-k pads results with noise. Scores aren't comparable across
# views (a words query scores lower against pictures than against words), so each view gets its own floor.
SPREAD = 0.1
RRF_K = 60  # reciprocal rank fusion: a hit's blended score is the sum of 1 / (RRF_K + rank) over the views
# Sparks (an AI idea, reference, or moment) are kept with the asset they helped make. One the artist never keeps on a
# saved asset expires on its own (a Mongo TTL index on expires_at).
SPARK_TTL = timedelta(days=2)
SPARK_KINDS = ("idea", "reference", "moment")
MAX_SHELF = 60
PATTERN_ASSETS = 300
RASTER_CACHE = 32  # recent layer PNGs (compressed), shared by every request: re-renders don't go back to Atlas
_rasters: OrderedDict[tuple[str, str], bytes] = OrderedDict()
_rasters_lock = threading.Lock()
# Words in a file name that say which save it was, not what it is: "fox_final_v3.psd" is a fox.
FILE_NOISE = re.compile(r"\b(v\d+|final|copy|edit|wip|draft|new|old|export|flat|layers?|\d{3,})\b", re.I)
GENERIC_NAMES = re.compile(r"^(untitled|artwork|image|img|drawing|sketch|canvas|scan|layer|photo|procreate|document)?$", re.I)


def name_from_file(filename: str) -> str:
    """The artist's own words for it, from the file name; empty when the name says nothing (``IMG_1234.png``)."""
    stem = re.sub(r"\.[A-Za-z0-9]+$", "", filename)
    words = FILE_NOISE.sub(" ", re.sub(r"[_\-.]+", " ", stem))
    words = " ".join(word for word in words.split() if not word.isdigit())
    return "" if GENERIC_NAMES.match(words.strip()) else " ".join(w if w.isupper() else w.capitalize() for w in words.split())[:80]


def pixel_signature(layers: list) -> list:
    """What an import brought in, comparable across saves: each pixel layer's content, name, and state."""
    rows = [layer if isinstance(layer, dict) else layer.model_dump() for layer in layers]
    return [(row["name"], row.get("visible", True), round(row.get("opacity", 1), 3), row["raster"]["id"]) for row in rows if row.get("raster")]


def meaning(record: dict) -> str:
    """What an asset is, in words: the ``meaning`` view (and the words half of the ``whole`` one)."""
    head = f"{record.get('name', '')}, a {record.get('type', 'prop')}".strip(", ")
    return f"{head}. {record.get('description', '')}".strip()


# The order of the parts is the order of the per-part vectors (embedding_part0, _part1, _part2).
EMBED = Image("image") + Text(meaning, label="About") + Text("tags", label="Tags")
VIEWS = {"whole": VECTOR_PATH, "look": part_path(0), "meaning": part_path(1), "tags": part_path(2)}
assert tuple(VIEWS) == PERSPECTIVES


class AssetError(ValueError):
    """The request is valid JSON but refers to something that doesn't exist or doesn't fit."""


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def event(by: str, action: str, detail: str = "") -> dict:
    return {"at": now(), "by": by, "action": action, "detail": detail[:240]}


def trail(previous: dict | None, *batches: list[dict]) -> list[dict]:
    """The stored audit trail plus this save's events, newest last, capped."""
    events = list((previous or {}).get("history", []))
    for batch in batches:
        events += batch
    return events[-MAX_TRAIL:]


def asset_summary(record: dict) -> dict:
    origin = record.get("origin")
    return {
        "id": record["id"], "name": record["name"], "type": record["type"],
        "description": record.get("description", ""), "tags": record.get("tags", []),
        "version": record["version"], "updated_at": record["updated_at"],
        "image_url": f"/api/assets/{record['id']}/image?v={record['version']}",
        **({"origin": {key: origin.get(key) for key in ("asset_id", "name", "version", "brief")}} if origin else {}),
        **({"stats": {key: record["stats"].get(key) for key in ("strokes", "hand_share", "draw_ms", "ink_px", "colors", "palette")}}
           if record.get("stats") else {}),
    }


def spark_summary(record: dict) -> dict:
    return {"id": record["id"], "kind": record["kind"], "prompt": record.get("prompt", ""), "note": record.get("note", ""),
            "why": record.get("why", ""), "rule": record.get("rule", ""), "created_at": record["created_at"],
            "asset_id": record.get("asset_id"), "version": record.get("version"),
            **({"image_url": f"/api/sparks/{record['id']}/image"} if record.get("png") else {})}


def remap_ids(value, ids: dict[str, str]):
    """A copy of a record with every old id swapped for its new one, wherever it appears."""
    if isinstance(value, str):
        return ids.get(value, value)
    if isinstance(value, list):
        return value if value and isinstance(value[0], float) else [remap_ids(item, ids) for item in value]
    if isinstance(value, dict):
        return {key: remap_ids(item, ids) for key, item in value.items()}
    return value


def as_list(vector) -> list[float] | None:
    if isinstance(vector, Binary):
        return list(vector.as_vector().data)
    return list(vector) if vector else None


def within_spread(rows: list[dict], spread: float = SPREAD) -> list[dict]:
    if not rows:
        return rows
    floor = float(rows[0]["score"]) - spread
    return [row for row in rows if float(row["score"]) >= floor]


def blend(views: dict[str, list[dict]]) -> list[dict]:
    """Reciprocal rank fusion: what ranks well from several perspectives rises; one view can't dominate on scale."""
    fused: dict[str, dict] = {}
    for view, rows in views.items():
        for rank, row in enumerate(rows, 1):
            hit = fused.setdefault(row["id"], {**row, "ranks": {}, "scores": {}, "rrf": 0.0})
            hit["ranks"][view] = rank
            hit["scores"][view] = row["score"]
            hit["rrf"] += 1 / (RRF_K + rank)
    return sorted(fused.values(), key=lambda hit: -hit["rrf"])


class Assets(Scoped):
    def __init__(self, library: Library, *, asset_min_score: float = 0.0) -> None:
        self.library = library
        self.asset_min_score = asset_min_score
        self.assets = library.atlas.collection(
            "assets", embed=EMBED, late=True,
            key="id", filters=["owner", "type", "tags", "hand_share", "colors"],
        )
        # Every saved version, kept as it was: the path from first doodle to finished asset.
        self.versions = self.assets.mongo.database["asset_versions"]
        self.sparks = self.assets.mongo.database["sparks"]
        # Imported pixels, once per owner by content (SHA-256 of the PNG): versions and assets share unchanged layers.
        self.rasters = self.assets.mongo.database["rasters"]

    def scoped(self, owner: str) -> "Assets":
        view = super().scoped(owner)
        view.library = self.library.scoped(owner)
        return view

    @property
    def collections(self) -> list:
        return [self.assets]

    # ------------------------------------------------------------------ saving
    def save_asset(self, asset: Asset, asset_id: str | None = None) -> dict:
        previous = self.get_asset(asset_id) if asset_id else None
        if asset_id and previous is None:
            raise AssetError("Asset not found.")
        new_id = asset_id or str(uuid4())
        origin = self._origin(asset, new_id) or (previous or {}).get("origin")
        version = previous["version"] + 1 if previous else 1
        server = [event("studio", "Saved", f"v{version}")]
        if asset.origin and not (previous and previous.get("origin")):
            server.insert(0, event("ai", "Variation", (
                f"of {origin['name']} v{origin['version']}: {origin['brief']} "
                f"(kept {origin['kept']} of the artist's strokes, added {origin['added']})")))
        picture = render_image(asset.layers)
        image = png_bytes(picture)
        stamp = now()
        stats = art_stats(asset.layers, picture)
        record = {
            **asset.model_dump(exclude={"sparks"}), "id": new_id, "owner": self.q()["owner"], "stats": stats,
            "hand_share": stats["hand_share"], "colors": stats["colors"],
            "version": version, "origin": origin,
            "history": trail(previous, [e.model_dump() for e in asset.history], server),
            "sparks": (previous or {}).get("sparks", []),
            "source": asset.source.model_dump() if asset.source else (previous or {}).get("source"),
            "created_at": previous["created_at"] if previous else stamp, "updated_at": stamp,
            "image": image, "png": base64.b64encode(image).decode("ascii"),
        }
        self._embed([record])
        self.snapshot_version(record)
        linked = self.link_sparks(new_id, version, asset.sparks)
        if linked:
            self.shelve(new_id)
        return {**asset_summary(record), **({"sparks_linked": linked} if linked else {})}

    def _embed(self, records: list[dict]) -> None:
        result = self.assets.add(records, retries=1)
        if result.added != len(records) or result.failed or result.skipped:
            raise LibraryError("Asset embedding failed; no save was confirmed.")

    def snapshot_version(self, record: dict) -> None:
        self.versions.replace_one(self.q({"asset_id": record["id"], "version": record["version"]}), {
            "asset_id": record["id"], "owner": self.q()["owner"], "version": record["version"], "name": record["name"], "layers": record["layers"],
            "stats": record.get("stats") or art_stats([Layer.model_validate(layer) for layer in record["layers"]]),
            "png": record["png"], "saved_at": record["updated_at"],
        }, upsert=True)

    def asset_versions(self, asset_id: str) -> list[dict]:
        rows = self.versions.find(self.q({"asset_id": asset_id}), {"_id": 0, "png": 0, "layers": 0, "owner": 0}).sort("version", 1)
        return [{**row, "image_url": f"/api/assets/{asset_id}/versions/{row['version']}/image"} for row in rows]

    def version_png(self, asset_id: str, version: int) -> str | None:
        row = self.versions.find_one(self.q({"asset_id": asset_id, "version": version}), {"_id": 0, "png": 1})
        return row["png"] if row else None

    def version_layers(self, asset_id: str, version: int) -> list[dict] | None:
        row = self.versions.find_one(self.q({"asset_id": asset_id, "version": version}), {"_id": 0, "layers": 1})
        return row["layers"] if row else None

    def _origin(self, asset: Asset, asset_id: str) -> dict | None:
        if asset.origin is None:
            return None
        parent = self.get_asset(asset.origin.asset_id)
        if parent is None or parent["id"] == asset_id:
            raise AssetError("The asset this is a variation of no longer exists.")
        if asset.origin.version > parent["version"]:
            raise AssetError(f"Asset {parent['name']!r} has no version {asset.origin.version}.")
        return {**asset.origin.model_dump(), "name": parent["name"]}

    # ------------------------------------------------------------------ reading
    def get_asset(self, asset_id: str) -> dict | None:
        return self.assets.mongo.find_one(self.q({"id": asset_id}), {"_id": 0, **{path: 0 for path in VIEWS.values()}})

    def family(self, asset: dict) -> dict:
        """Lineage, exactly: the asset it was varied from, and the variations made from it."""
        origin = asset.get("origin") or {}
        parent = self.get_asset(origin["asset_id"]) if origin.get("asset_id") else None
        light = {"_id": 0, "png": 0, "layers": 0, "image": 0, "history": 0, **{path: 0 for path in VIEWS.values()}}
        variants = list(self.assets.mongo.find(self.q({"origin.asset_id": asset["id"]}), light).sort("updated_at", -1).limit(60))
        siblings = list(self.assets.mongo.find(
            self.q({"origin.asset_id": parent["id"], "id": {"$ne": asset["id"]}}), light).sort("updated_at", -1).limit(60)) if parent else []
        return {
            "parent": {**asset_summary(parent), "from_version": origin.get("version"), "brief": origin.get("brief", "")}
            if parent else None,
            "variants": [asset_summary(variant) for variant in variants],
            "siblings": [asset_summary(sibling) for sibling in siblings],
        }

    def filters(self, asset_type: str | None = None, *, hand_min: float | None = None, color: str | None = None) -> dict:
        where: dict = self.q()
        if asset_type:
            where["type"] = asset_type
        if hand_min is not None:
            where["hand_share"] = {"$gte": hand_min}
        if color:
            if color not in COLOR_FAMILIES:
                raise AssetError(f"color must be one of {', '.join(COLOR_FAMILIES)}.")
            where["colors"] = color
        return where

    def list_assets(self, query: str = "", asset_type: str | None = None, *, hand_min: float | None = None,
                    color: str | None = None) -> list[dict]:
        """Assets by words (the ``whole`` view) or latest first, filtered by type and by how they were made."""
        where = self.filters(asset_type, hand_min=hand_min, color=color)
        if query:
            records = list(self.assets.search(query).rerank(False).limit(24).where(**where))
            return [{**asset_summary(record),
                     **({"score": round(float(record.score), 4)} if getattr(record, "score", None) is not None else {})}
                    for record in records]
        records = list(self.assets.mongo.find(
            where, {"_id": 0, "png": 0, "layers": 0, "sparks": 0, **{path: 0 for path in VIEWS.values()}},
        ).sort("updated_at", -1).limit(60))
        return [asset_summary(record) for record in records]

    def similar_to(self, layers: list[Layer]) -> list[dict]:
        """Assets that look like an unsaved drawing: "you may already have this" before saving a new one."""
        crop = ink_crop([layer for layer in layers if layer.visible])
        if crop is None:
            return []
        hits = self.assets.search(crop[0]).rerank(False).limit(SIMILAR_ASSETS).where(**self.q())
        return [{**asset_summary(hit), "score": round(float(hit.score), 4)} for hit in hits
                if float(hit.score) >= self.asset_min_score][:SIMILAR_ASSETS]

    # ------------------------------------------------------------------ perspectives
    def _view_search(self, view: str, vector: list[float], k: int, where: dict) -> list[dict]:
        # Cinematlas' private vector-search helper (pinned version): one $vectorSearch on one view's path.
        return self.assets._vector_search(VIEWS[view], vector, k, where)

    def perspectives(self, *, inputs: list | None = None, asset_id: str | None = None, where: dict | None = None,
                     limit: int = 12) -> dict:
        """One query, ranked by every view, then blended.

        ``inputs`` (words and/or images) are embedded once, as one interleaved Voyage input, and that single vector
        is searched against all four views. With ``asset_id``, nothing is embedded: each view is searched with the
        asset's own vector for that view (how it looks finds look-alikes; what it means finds kin).
        """
        where = where or self.q()
        started = time.perf_counter()
        if asset_id:
            doc = self.assets.mongo.find_one(self.q({"id": asset_id}), {"_id": 0, "id": 1, "name": 1, **{p: 1 for p in VIEWS.values()}})
            if doc is None:
                raise AssetError("Asset not found.")
            vectors = {view: as_list(doc.get(path)) for view, path in VIEWS.items()}
            vectors = {view: vector for view, vector in vectors.items() if vector}
            if not vectors:
                raise AssetError("This asset has no vectors yet. Save it again.")
            embeddings = 0
        else:
            if not inputs:
                raise AssetError("Search with words, a sketch, or a picture.")
            vector = self.assets._query_vector(inputs)
            vectors = {view: vector for view in VIEWS}
            embeddings = 1
        embedded = time.perf_counter()
        views = {}
        for view, vector in vectors.items():
            rows = self._view_search(view, vector, limit + 1, where)
            rows = [{**row, "score": float(row["score"])} for row in rows if row["id"] != asset_id][:limit]
            views[view] = within_spread(rows)
        blended = blend(views)[:limit]
        card = lambda row: {**asset_summary(row), "score": round(row["score"], 4)}  # noqa: E731
        return {
            "blend": [{**asset_summary(hit), "ranks": hit["ranks"], "scores": {v: round(s, 4) for v, s in hit["scores"].items()},
                       "rrf": round(hit["rrf"], 5)} for hit in blended],
            "views": {view: [card(row) for row in rows] for view, rows in views.items()},
            **({"of": {"id": doc["id"], "name": doc["name"]}} if asset_id else {}),
            "timing": {"embed_ms": round((embedded - started) * 1000), "embeddings": embeddings, "searches": len(views),
                       "search_ms": round((time.perf_counter() - embedded) * 1000)},
        }

    # ------------------------------------------------------------------ ingest: the artist's own files, pixels intact
    def put_raster(self, picture: PILImage.Image) -> str:
        data = png_bytes(picture)
        raster_id = hashlib.sha256(data).hexdigest()
        self.rasters.update_one(self.q({"id": raster_id}), {"$setOnInsert": {
            "id": raster_id, "owner": self.q()["owner"], "png": Binary(data), "width": picture.width, "height": picture.height,
            "created_at": now()}}, upsert=True)
        return raster_id

    def raster_png(self, raster_id: str) -> bytes | None:
        key = (self.q()["owner"], raster_id)
        with _rasters_lock:
            if key in _rasters:
                _rasters.move_to_end(key)
                return _rasters[key]
        row = self.rasters.find_one(self.q({"id": raster_id}), {"_id": 0, "png": 1})
        if row is None:
            return None
        data = bytes(row["png"])
        with _rasters_lock:
            _rasters[key] = data
            while len(_rasters) > RASTER_CACHE:
                _rasters.popitem(last=False)
        return data

    def raster_image(self, raster_id: str) -> PILImage.Image | None:
        """The owner-bound pixel source renderers use (set per request in main.authenticate)."""
        data = self.raster_png(raster_id)
        return PILImage.open(io.BytesIO(data)) if data else None

    def ingest_layers(self, parsed: Parsed) -> list[Layer]:
        """The file's layers on Underdraw's shared canvas: the document fitted (whole, centered), each layer's pixels
        stored once and placed exactly where they were painted."""
        width, height = parsed.stored_size
        fit = min(CANVAS_WIDTH / width, CANVAS_HEIGHT / height)
        left, top = (CANVAS_WIDTH - width * fit) / 2, (CANVAS_HEIGHT - height * fit) / 2
        unit = lambda value, side: round(value / side, 5)  # noqa: E731
        return [Layer(name=layer.name, visible=layer.visible, opacity=round(layer.opacity, 3), raster=RasterRef(
            id=self.put_raster(layer.image), x=unit(left + layer.left * fit, CANVAS_WIDTH), y=unit(top + layer.top * fit, CANVAS_HEIGHT),
            w=unit(layer.image.width * fit, CANVAS_WIDTH), h=unit(layer.image.height * fit, CANVAS_HEIGHT)))
            for layer in parsed.layers]

    def find_imported(self, filename: str) -> dict | None:
        """The asset this file was brought in as before: dropping it again makes the next version."""
        return self.assets.mongo.find_one(self.q({"source.file": filename}), {"_id": 0, **{path: 0 for path in VIEWS.values()}},
                                          sort=[("updated_at", -1)])

    def prune_rasters(self) -> int:
        """Pixels no asset or saved version uses anymore are deleted (a deleted asset takes its pixels with it)."""
        used = set(self.assets.mongo.distinct("layers.raster.id", self.q())) | set(self.versions.distinct("layers.raster.id", self.q()))
        return self.rasters.delete_many(self.q({"id": {"$nin": sorted(used)}})).deleted_count

    # ------------------------------------------------------------------ sparks: the AI help behind an asset
    def add_spark(self, kind: str, prompt: str, *, note: str = "", png: bytes | None = None, **extra: str) -> dict:
        """Every AI spark is remembered with its prompt (and picture). It joins an asset's shelf when the artist keeps
        it and saves; otherwise it expires."""
        assert kind in SPARK_KINDS
        record = {"id": str(uuid4()), "owner": self.q()["owner"], "kind": kind, "prompt": prompt[:300], "note": note[:200],
                  **{key: value[:200] for key, value in extra.items() if value}, "created_at": now(),
                  "expires_at": datetime.now(timezone.utc) + SPARK_TTL,
                  **({"png": base64.b64encode(png).decode("ascii")} if png else {})}
        self.sparks.insert_one(record)
        return spark_summary(record)

    def link_sparks(self, asset_id: str, version: int, ids: list[str]) -> int:
        """The sparks kept while making this version join the asset's shelf for good (no longer expiring). One already
        on another asset's shelf stays there."""
        if not ids:
            return 0
        result = self.sparks.update_many(
            self.q({"id": {"$in": list(dict.fromkeys(ids))}, "$or": [{"asset_id": {"$exists": False}}, {"asset_id": asset_id}]}),
            {"$set": {"asset_id": asset_id, "version": version}, "$unset": {"expires_at": ""}})
        return result.modified_count

    def asset_sparks(self, asset_id: str) -> list[dict]:
        # Just the words, plus one character of the picture (enough to know there is one): never the picture itself.
        fields = {"_id": 0, **{key: 1 for key in ("id", "kind", "prompt", "note", "why", "rule", "created_at", "version")},
                  "png": {"$substrCP": [{"$ifNull": ["$png", ""]}, 0, 1]}}
        rows = self.sparks.find(self.q({"asset_id": asset_id}), fields).sort("created_at", -1).limit(MAX_SHELF)
        return [{key: value for key, value in spark_summary(row).items() if key != "asset_id"} for row in rows]

    def shelve(self, asset_id: str) -> list[dict]:
        """One native shape: the shelf (what each spark was, not its picture) lives on the asset document, because it's
        read with the asset. The pictures stay in ``sparks``, fetched only when shown."""
        shelf = self.asset_sparks(asset_id)
        self.assets.mongo.update_one(self.q({"id": asset_id}), {"$set": {"sparks": shelf}})
        return shelf

    def spark_png(self, spark_id: str) -> str | None:
        row = self.sparks.find_one(self.q({"id": spark_id}), {"_id": 0, "png": 1})
        return row.get("png") if row else None

    def delete_spark(self, spark_id: str) -> None:
        spark = self.sparks.find_one_and_delete(self.q({"id": spark_id}), {"_id": 0, "asset_id": 1})
        if spark is None:
            raise AssetError("Spark not found.")
        if spark.get("asset_id"):
            self.assets.mongo.update_one(self.q({"id": spark["asset_id"]}), {"$pull": {"sparks": {"id": spark_id}}})

    def shelve_linked_sparks(self) -> int:
        """Shelves kept before they lived on the asset document are copied onto it (metadata only; safe to re-run)."""
        shelved = 0
        for asset_id in self.sparks.distinct("asset_id", {"asset_id": {"$exists": True}}):
            doc = self.assets.mongo.find_one({"id": asset_id, "sparks.0": {"$exists": False}}, {"_id": 0, "owner": 1})
            if doc and self.scoped(doc["owner"]).shelve(asset_id):
                shelved += 1
        return shelved

    # ------------------------------------------------------------------ patterns: Voyage, looking across the library
    def library_context(self) -> dict:
        """What the library holds, in a few words, so an AI Spark fits it (no vectors, no embeddings)."""
        rows = list(self.assets.mongo.find(self.q(), {"_id": 0, "name": 1, "tags": 1, "type": 1}).sort("updated_at", -1).limit(80))
        tags = Counter(tag for row in rows for tag in row.get("tags", []))
        return {"names": [row["name"] for row in rows[:16]], "tags": [tag for tag, _ in tags.most_common(12)],
                "types": dict(Counter(row.get("type", "other") for row in rows))}

    def patterns(self) -> dict:
        """Twins, rhymes, drift, themes and gaps, and loners: found by comparing the vectors every asset already has,
        view against view. Zero embeddings."""
        started = time.perf_counter()
        rows = list(self.assets.mongo.find(
            self.q(), {"_id": 0, "png": 0, "layers": 0, "image": 0, "history": 0, "sparks": 0}).sort("updated_at", -1).limit(PATTERN_ASSETS))
        records = [{"card": asset_summary(row), "type": row.get("type"), "tags": row.get("tags", []),
                    "vectors": {view: as_list(row.get(path)) for view, path in VIEWS.items()}} for row in rows]
        found = patterns.find(records)
        return {**found, "timing": {"ms": round((time.perf_counter() - started) * 1000), "embeddings": 0,
                                    "comparisons": len(rows) * (len(rows) - 1) // 2 * 3}}

    # ------------------------------------------------------------------ changing
    def delete_asset(self, asset_id: str) -> None:
        if self.assets.mongo.delete_one(self.q({"id": asset_id})).deleted_count == 0:
            raise AssetError("Asset not found.")
        self.versions.delete_many(self.q({"asset_id": asset_id}))
        self.sparks.delete_many(self.q({"asset_id": asset_id}))
        self.prune_rasters()

    def delete_many(self, asset_ids: list[str]) -> int:
        ids = list(dict.fromkeys(asset_ids))
        if not ids:
            return 0
        deleted = self.assets.mongo.delete_many(self.q({"id": {"$in": ids}})).deleted_count
        if deleted:
            self.versions.delete_many(self.q({"asset_id": {"$in": ids}}))
            self.sparks.delete_many(self.q({"asset_id": {"$in": ids}}))
            self.prune_rasters()
        return deleted

    def clear_library(self) -> dict:
        """Delete every asset, version, spark, and raster belonging to this owner only."""
        removed = {}
        for store in self.stores:
            removed[store.name] = store.delete_many(self.q()).deleted_count
        return removed

    def update_metadata(self, asset_id: str, patch: AssetMetadataUpdate) -> dict:
        """Rename, re-type, describe, or re-tag an asset in place, keeping its art version and re-embedding words."""
        record = self.get_asset(asset_id)
        if record is None:
            raise AssetError("Asset not found.")
        changes = []
        if patch.name is not None and patch.name != record["name"]:
            record["name"] = patch.name
            changes.append(f"renamed to {patch.name!r}")
        if patch.type is not None and patch.type != record["type"]:
            record["type"] = patch.type
            changes.append(f"type -> {patch.type}")
        if patch.description is not None and patch.description != record.get("description", ""):
            record["description"] = patch.description
            changes.append("updated description")
        if patch.tags is not None and patch.tags != record.get("tags", []):
            record["tags"] = patch.tags
            changes.append("updated tags")
        if not changes:
            return asset_summary(record)
        record["updated_at"] = now()
        record["history"] = trail(record, [event("artist", "Organized", ", ".join(changes))])
        if record.get("png"):
            record["image"] = base64.b64decode(record["png"])
        else:
            record["image"] = png_bytes(render_image([Layer.model_validate(layer) for layer in record["layers"]]))
            record["png"] = base64.b64encode(record["image"]).decode("ascii")
        record.pop("_key", None)
        self._embed([record])
        return asset_summary(record)

    def organize_many(self, asset_ids: list[str], *, asset_type: str | None = None, add_tags: list[str] | None = None) -> int:
        """Batch-update type and/or add tags across selected assets, re-embedding updated records."""
        ids = list(dict.fromkeys(asset_ids))
        if not ids:
            return 0
        docs = list(self.assets.mongo.find(self.q({"id": {"$in": ids}}), {"_id": 0, **{path: 0 for path in VIEWS.values()}}))
        updated: list[dict] = []
        stamp = now()
        for doc in docs:
            changed = False
            parts = []
            if asset_type is not None and doc.get("type") != asset_type:
                doc["type"] = asset_type
                changed = True
                parts.append(f"type -> {asset_type}")
            if add_tags:
                merged = list(dict.fromkeys([*doc.get("tags", []), *add_tags]))[:MAX_TAGS]
                if merged != doc.get("tags", []):
                    doc["tags"] = merged
                    changed = True
                    parts.append("tags")
            if not changed:
                continue
            doc["updated_at"] = stamp
            doc["history"] = trail(doc, [event("artist", "Organized", ", ".join(parts))])
            if doc.get("png"):
                doc["image"] = base64.b64decode(doc["png"])
            else:
                doc["image"] = png_bytes(render_image([Layer.model_validate(layer) for layer in doc["layers"]]))
                doc["png"] = base64.b64encode(doc["image"]).decode("ascii")
            doc.pop("_key", None)
            updated.append(doc)
        if updated:
            self._embed(updated)
        return len(updated)

    def reembed_missing_views(self) -> int:
        """Assets saved before they had per-view vectors get embedded again (billable Voyage calls, once)."""
        todo = list(self.assets.mongo.find({VIEWS["look"]: {"$exists": False}, "png": {"$exists": True}},
                                           {"_id": 0, **{path: 0 for path in VIEWS.values()}}))
        for start in range(0, len(todo), 16):
            batch = [{key: value for key, value in record.items() if key != "_key"} for record in todo[start:start + 16]]
            for record in batch:
                record["image"] = base64.b64decode(record["png"])
            self._embed(batch)
        return len(todo)

    # ------------------------------------------------------------------ whole libraries
    @property
    def stores(self) -> list:
        """Every owner-scoped Mongo collection."""
        return [self.assets.mongo, self.versions, self.sparks, self.rasters]

    def counts(self) -> dict:
        return {"assets": self.assets.mongo.count_documents(self.q())}

    def copy_library(self, source: str) -> dict:
        """Copy another owner's whole library into this one under fresh ids (vectors included: nothing is re-embedded).

        Ids are remapped everywhere they appear (lineage, versions), so the copy is a self-contained twin.
        """
        if source == self.q()["owner"]:
            raise AssetError("That library is already yours.")
        ids = {row["id"]: str(uuid4()) for store in (self.assets.mongo, self.sparks)
               for row in store.find({"owner": source}, {"_id": 0, "id": 1})}
        copied = {}
        for store in self.stores:
            docs = []
            for doc in store.find({"owner": source}):
                doc.pop("_id", None)
                doc = {**remap_ids(doc, ids), "owner": self.q()["owner"]}
                if "_key" in doc and "id" in doc:
                    doc["_key"] = doc["id"]
                docs.append(doc)
            if docs:
                store.insert_many(docs)
            copied[store.name] = len(docs)
        return copied

    def add_starter(self, source: str) -> dict:
        """The starter pack: copy the shared ready-made assets this library doesn't have yet, with their versions
        and search vectors (nothing is re-embedded). Each copy remembers its starter, so it's never added twice."""
        owner = self.q()["owner"]
        if source == owner:
            raise AssetError("That library is already yours.")
        have = {doc["starter"]: doc["id"] for doc in self.assets.mongo.find({"owner": owner}, {"_id": 0, "id": 1, "starter": 1})
                if doc.get("starter")}
        wanted = [doc for doc in self.assets.mongo.find({"owner": source}) if doc["id"] not in have]
        # Lineage to a starter already in the library points at the artist's copy of it.
        ids = {**have, **{doc["id"]: str(uuid4()) for doc in wanted}}
        assets = []
        for doc in wanted:
            doc.pop("_id", None)
            copy = {**remap_ids(doc, ids), "owner": owner, "starter": doc["id"]}
            copy["_key"] = copy["id"]
            assets.append(copy)
        versions = []
        for doc in self.versions.find({"owner": source}):
            if doc.get("asset_id") in ids and doc["asset_id"] not in have:
                doc.pop("_id", None)
                versions.append({**remap_ids(doc, ids), "owner": owner})
        if assets:
            self.assets.mongo.insert_many(assets)
        if versions:
            self.versions.insert_many(versions)
        return {"assets": len(assets), "asset_versions": len(versions)}

    def imported_catalog(self) -> dict[str, str]:
        """Map pre-baked catalog slug -> asset id for items already imported into this library."""
        rows = self.assets.mongo.find(self.q({"catalog_slug": {"$exists": True}}), {"_id": 0, "id": 1, "catalog_slug": 1})
        return {row["catalog_slug"]: row["id"] for row in rows if row.get("catalog_slug")}

    def import_prebaked(self, items: list[dict]) -> list[dict]:
        """Import selected pre-baked starter assets into this library (idempotent per slug)."""
        existing = self.imported_catalog()
        imported: list[dict] = []
        stamp = now()
        for item in items:
            slug = item["slug"]
            if slug in existing:
                doc = self.get_asset(existing[slug])
                if doc:
                    imported.append(asset_summary(doc))
                    continue
            asset = Asset.model_validate({
                "name": item["name"],
                "type": item["type"],
                "description": item["description"],
                "tags": item["tags"],
                "layers": item["layers"],
                "history": [{"at": stamp, "by": "studio", "action": "Imported starter", "detail": f"{item['name']} ({slug})"}],
            })
            saved = self.save_asset(asset)
            self.assets.mongo.update_one(self.q({"id": saved["id"]}), {"$set": {"catalog_slug": slug}})
            imported.append(saved)
        return imported

    def claim_unowned(self, owner: str) -> dict:
        """One-time migration: work saved before accounts existed gets an owner."""
        return {store.name: store.update_many({"owner": {"$exists": False}}, {"$set": {"owner": owner}}).modified_count
                for store in self.stores}

    def adopt_ideas(self, ideas) -> tuple[int, int]:
        """Ideas were a second kind of save (loose drawings). Now everything is an asset: each idea becomes an asset of
        type "other", with its words, tags, and dates, embedded four ways (billable Voyage calls, once). Returns
        (adopted, failed); the old collection should only be dropped when nothing failed."""
        adopted = failed = 0
        for doc in ideas.find({}, {"_id": 0}):
            if not doc.get("owner") or not doc.get("id"):
                failed += 1
                continue
            mine = self.scoped(doc["owner"])
            if mine.assets.mongo.count_documents(mine.q({"id": doc["id"]})):
                continue
            try:
                layers = [Layer.model_validate(layer) for layer in upgrade_legacy(doc)["layers"]]
                image = png_bytes(render_image(layers))
                stats = art_stats(layers)
                created = doc.get("created_at") or now()
                record = {
                    "id": doc["id"], "owner": doc["owner"], "name": (doc.get("title") or "Untitled")[:80], "type": "other",
                    "description": doc.get("description", ""), "tags": doc.get("tags", []),
                    "layers": [layer.model_dump() for layer in layers], "origin": None, "stats": stats,
                    "hand_share": stats["hand_share"], "colors": stats["colors"], "version": 1,
                    "history": [event("studio", "Adopted", "Saved as an idea; every save is an asset now")],
                    "created_at": created, "updated_at": created, "image": image, "png": base64.b64encode(image).decode("ascii"),
                }
                mine._embed([record])
                mine.snapshot_version(record)
                adopted += 1
            except (ValueError, LibraryError):
                failed += 1
        return adopted, failed

    def ready(self) -> bool:
        return all(
            any(index.get("queryable") is True for index in collection.mongo.list_search_indexes(collection.index_name))
            for collection in self.collections
        )
