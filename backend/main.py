import base64
import html
import io
import urllib.parse
import logging
import os
import re
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID

from cinematlas.exceptions import CinematlasError
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi import Path as Path_
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from google.genai.errors import APIError as GeminiError
from pydantic import BaseModel, Field, ValidationError
from pymongo.errors import PyMongoError
from starlette.concurrency import run_in_threadpool
from voyageai.error import VoyageError

from PIL import Image as PILImage, UnidentifiedImageError

from backend import boot
from backend.ai import AIError, AIUnavailable, Sparks
from backend.assets import AssetError, Assets
from backend.auth import (DEMO_OWNER, LEGACY_SESSION_COOKIE, SESSION_COOKIE, AuthError, AuthUnavailable, Budget, MStash, OpenAuth,
                          Throttle, jwt_claims, service_owner, setting)
from backend.export import FORMATS, export
from backend import ingest
from backend.assets import asset_summary, name_from_file, pixel_signature
from backend.library import CANVAS_HEIGHT, CANVAS_WIDTH, RASTERS, Library, LibraryError, ink_crop
from backend.models import (
    ASSET_TYPES, MAX_LAYERS, RASTER_ID, Asset, AssetMetadataUpdate, AssetSearch, BulkDeleteRequest, BulkOrganizeRequest,
    CatalogImportRequest, HistoryEvent, IdeaRequest, ImportSource, Layer, LayersRequest, MomentRequest,
    PhotoSketchRequest, RasterUploadRequest, ReferenceRequest, RefineRequest, SketchRequest, TagRequest, VariationPlanRequest, VariationRequest,
)
from backend.prebaked import PREBAKED, PREBAKED_BY_SLUG, prebaked_png, prebaked_summary

ROOT = Path(__file__).resolve().parent.parent
MAX_BODY = 2 * 1024 * 1024
MAX_SEARCH_BODY = 4 * 1024 * 1024  # a sketch plus a (downsized) reference picture
logger = logging.getLogger("animation_studio")


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    library = Library()
    app.state.library = library
    app.state.assets = Assets(library, asset_min_score=float(os.environ.get("SIMILAR_ASSET_MIN_SCORE", "0.75")))
    app.state.ai = Sparks()
    app.state.auth = MStash.from_env()
    try:
        yield
    finally:
        library.close()


app = FastAPI(title="Underdraw", lifespan=lifespan)


async def service_error(request: Request, exc: Exception) -> JSONResponse:
    # Do not log provider messages: signed connection strings can appear in them.
    logger.error("Service failure on %s (%s)", request.url.path, type(exc).__name__)
    return JSONResponse(
        status_code=503,
        content={"detail": "Atlas or Voyage is unavailable. Check credentials, indexes, and service access."},
    )


for error in (LibraryError, CinematlasError, PyMongoError, VoyageError):
    app.add_exception_handler(error, service_error)


@app.exception_handler(GeminiError)
async def gemini_error(request: Request, exc: GeminiError) -> JSONResponse:
    logger.error("Gemini failure on %s (%s %s)", request.url.path, type(exc).__name__, exc.code)
    busy = exc.code == 429
    return JSONResponse(
        status_code=429 if busy else 503,
        content={"detail": "Gemini is busy. Wait a moment and spark again." if busy
                 else "Gemini is unavailable. Check GEMINI_API_KEY and service access."},
    )


# ---------------------------------------------------------------- accounts: every /api call has an owner
PUBLIC = {("GET", "/api/ready"), ("GET", "/api/auth/config"), ("POST", "/api/session"), ("DELETE", "/api/session"),
          ("POST", "/api/auth/signup"), ("POST", "/api/auth/login")}
SIGN_INS = Throttle()
# Behind a TLS-terminating proxy (Render, Fly, a load balancer) the app sees plain http.
# Render sets RENDER=true and always sits behind its TLS proxy, so trust it there unless told otherwise.
TRUST_PROXY = os.environ.get("TRUST_PROXY", "1" if os.environ.get("RENDER") else "").strip().lower() in ("1", "true", "yes", "on")


def client_ip(request: Request) -> str:
    if TRUST_PROXY:
        hops = [hop.strip() for hop in request.headers.get("x-forwarded-for", "").split(",") if hop.strip()]
        if hops:
            return hops[0]
    return request.client.host if request.client else "unknown"


def is_https(request: Request) -> bool:
    forwarded = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
    return request.url.scheme == "https" or (TRUST_PROXY and forwarded == "https")


# Billable work, metered per member per hour (0 = unlimited). Gemini drafts are the expensive kind;
# Voyage embeds every save and every search by words, by drawing, or by picture (look-alikes reuse stored vectors).
AI_BUDGET = Budget("ai", "AI drafts", int(setting("AI_PER_HOUR", "60")))
EMBED_BUDGET = Budget("embeds", "saves and searches", int(setting("EMBEDS_PER_HOUR", "600")))
_ID = r"[0-9a-fA-F-]{36}"
METERED = [
    (AI_BUDGET, "POST", re.compile(r"/api/(sparks/(idea|reference|moment|sketch|refine)|describe|assets/" + _ID + r"/variations(/plan)?)")),
    (EMBED_BUDGET, "POST", re.compile(r"/api/(assets|assets/similar|assets/search|assets/bulk-organize|catalog/import|import)")),
    (EMBED_BUDGET, "PUT", re.compile(r"/api/assets/" + _ID)),
    (EMBED_BUDGET, "PATCH", re.compile(r"/api/assets/" + _ID)),
]
QUERY_SEARCH = re.compile(r"/api/assets")  # vector search only when there's a ?q=


def budget_for(request: Request) -> Budget | None:
    method, path = request.method, request.url.path
    for budget, verb, pattern in METERED:
        if method == verb and pattern.fullmatch(path):
            return budget
    if method == "GET" and QUERY_SEARCH.fullmatch(path) and request.query_params.get("q", "").strip():
        return EMBED_BUDGET
    return None


def wait_text(seconds: int) -> str:
    return f"{max(1, round(seconds / 60))} min" if seconds >= 60 else f"{seconds} s"


def session_token(request: Request) -> str:
    header = request.headers.get("authorization", "")
    if header.lower().startswith("bearer "):
        return header[7:].strip()
    return request.cookies.get(SESSION_COOKIE) or request.cookies.get(LEGACY_SESSION_COOKIE, "")


@app.middleware("http")
async def authenticate(request: Request, call_next):
    """No anonymous data access: each /api request is bound to one owner before any endpoint runs."""
    path = request.url.path
    if not path.startswith("/api/") or (request.method, path) in PUBLIC:
        return await call_next(request)
    auth = getattr(request.app.state, "auth", None)
    if auth is None:
        return JSONResponse(status_code=503, content={"detail": "Accounts aren't configured."})
    try:
        owner = service_owner(request.headers, request.client.host if request.client else None)
        if owner is None:
            token = session_token(request)
            if not token and not isinstance(auth, OpenAuth):
                raise AuthError("Sign in to open your studio.")
            user = await run_in_threadpool(auth.verify, token)
            owner, request.state.user = user.id, user
        request.state.owner = owner
    except AuthError as exc:
        return JSONResponse(status_code=401, content={"detail": str(exc)})
    except AuthUnavailable as exc:
        return JSONResponse(status_code=503, content={"detail": str(exc)})
    # Members get an hourly budget for billable calls; in-container scripts (seed, backfill) don't.
    budget = budget_for(request) if getattr(request.state, "user", None) else None
    if budget and budget.exhausted(owner):
        wait = budget.meter.retry_after(owner)
        return JSONResponse(status_code=429, headers={"Retry-After": str(wait)}, content={
            "detail": f"You've used this hour's {budget.limit} {budget.label}. More in {wait_text(wait)}."})
    # Pixel layers resolve through the member's own store, for this request only: no render can reach another library.
    rasters = RASTERS.set(request.app.state.assets.scoped(owner).raster_image)
    try:
        response = await call_next(request)
    finally:
        RASTERS.reset(rasters)
    if budget and response.status_code < 400:
        budget.meter.record(owner)
    return response


@app.exception_handler(AuthError)
async def auth_error(request: Request, exc: AuthError) -> JSONResponse:
    return JSONResponse(status_code=401, content={"detail": str(exc)})


@app.exception_handler(AuthUnavailable)
async def auth_unavailable(request: Request, exc: AuthUnavailable) -> JSONResponse:
    return JSONResponse(status_code=503, content={"detail": str(exc)})


def assets(request: Request) -> Assets:
    """This member's view of their assets."""
    return request.app.state.assets.scoped(request.state.owner)


def lib(request: Request) -> Library:
    return request.app.state.library.scoped(request.state.owner)


@app.exception_handler(AssetError)
async def asset_error(request: Request, exc: AssetError) -> JSONResponse:
    return JSONResponse(status_code=404 if "not found" in str(exc) else 422, content={"detail": str(exc)})


@app.exception_handler(AIError)
async def ai_error(request: Request, exc: AIError) -> JSONResponse:
    if isinstance(exc, AIUnavailable):
        logger.error("Gemini unreachable on %s (%s)", request.url.path, type(exc.__cause__).__name__)
    return JSONResponse(status_code=503 if isinstance(exc, AIUnavailable) else 502, content={"detail": str(exc)})


async def read_json(request: Request, model: type[BaseModel], limit: int = MAX_BODY) -> BaseModel:
    if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
        raise HTTPException(415, "Send application/json.")
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > limit:
            raise HTTPException(413, f"Request exceeds the {limit // (1024 * 1024)} MiB limit.")
    try:
        return model.model_validate_json(body)
    except ValidationError as exc:
        raise RequestValidationError(
            exc.errors(include_url=False, include_context=False, include_input=False)
        ) from exc


@app.api_route("/health", methods=["GET", "HEAD"])
def health() -> dict:
    return {"status": "ok"}


@app.get("/api/ready")
def ready(request: Request) -> dict:
    if boot.phase()["phase"] == "failed":  # say what to fix, without waiting on an unreachable cluster again
        raise HTTPException(503, boot.phase()["detail"])
    if not request.app.state.library.ready() or not request.app.state.assets.ready():
        state = boot.phase()
        raise HTTPException(503, state["detail"] if state["phase"] in ("indexing", "failed") and state["detail"]
                            else "Search indexes aren't ready yet. They're built automatically on start; give it a minute.")
    return {"status": "ready", "model": "voyage-multimodal-3.5", "phase": boot.phase()["phase"]}


class SessionRequest(BaseModel):
    token: str = Field(min_length=20, max_length=4096)


class Credentials(BaseModel):
    email: str = Field(min_length=3, max_length=254, pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
    password: str = Field(min_length=1, max_length=72)


class Prefs(BaseModel):
    model_config = {"extra": "forbid"}
    guide: list[str] = Field(default_factory=list, max_length=12)


def whoami(request: Request) -> dict:
    user = getattr(request.state, "user", None)
    mine = assets(request)
    owner = request.state.owner
    return {"user": {"id": owner, "email": user.email if user else ""}, "library": mine.counts(),
            "demo": mine.scoped(DEMO_OWNER).counts()["assets"] > 0,
            "budget": {budget.name: budget.status(owner) for budget in (AI_BUDGET, EMBED_BUDGET)}}


@app.get("/api/auth/config")
def auth_config(request: Request) -> dict:
    """Where the browser signs up and logs in (the m-stash publishable key is frontend-safe)."""
    return request.app.state.auth.config()


async def open_session(request: Request, token: str, **extra) -> JSONResponse:
    """Verify a token, then keep it only in an HttpOnly cookie, so images and API calls just work."""
    user = await run_in_threadpool(request.app.state.auth.verify, token)
    request.state.owner, request.state.user = user.id, user
    response = JSONResponse({**await run_in_threadpool(whoami, request), **extra})
    lifetime = int(float(jwt_claims(token).get("exp", 0)) - time.time()) if not isinstance(request.app.state.auth, OpenAuth) else 86400
    response.set_cookie(SESSION_COOKIE, token, max_age=max(60, min(lifetime, 7 * 86400)), httponly=True,
                        samesite="strict", secure=is_https(request), path="/")
    response.delete_cookie(LEGACY_SESSION_COOKIE, path="/", samesite="strict", httponly=True)
    return response


async def credentials(request: Request) -> Credentials:
    body = await read_json(request, Credentials)
    # Per address and per account: a spoofed proxy header can't buy unlimited guesses at one password.
    if not SIGN_INS.allow(client_ip(request)) or not SIGN_INS.allow(f"email:{body.email.strip().lower()}"):
        raise HTTPException(429, "Too many sign-in attempts. Wait a few minutes and try again.")
    return body


@app.post("/api/auth/signup")
async def sign_up(request: Request) -> JSONResponse:
    """Create a member through m-stash (server to server; the token never reaches page scripts)."""
    body = await credentials(request)
    if len(body.password) < 12:
        raise HTTPException(422, "Use a password of 12 to 72 characters. A short phrase works well.")
    token, created = await run_in_threadpool(request.app.state.auth.signup, body.email.strip().lower(), body.password)
    return await open_session(request, token, created=created)


@app.post("/api/auth/login")
async def log_in(request: Request) -> JSONResponse:
    body = await credentials(request)
    token = await run_in_threadpool(request.app.state.auth.login, body.email.strip().lower(), body.password)
    return await open_session(request, token, created=False)


@app.post("/api/session")
async def start_session(request: Request) -> JSONResponse:
    """Trade an m-stash token minted elsewhere (e.g. by mstash.js) for an Underdraw session."""
    body = await read_json(request, SessionRequest)
    return await open_session(request, body.token)


@app.get("/api/session")
def get_session(request: Request) -> dict:
    return whoami(request)


@app.delete("/api/session", status_code=204)
def end_session() -> Response:
    response = Response(status_code=204)
    response.delete_cookie(SESSION_COOKIE, path="/", samesite="strict", httponly=True)
    response.delete_cookie(LEGACY_SESSION_COOKIE, path="/", samesite="strict", httponly=True)
    return response


@app.get("/api/prefs")
def get_prefs(request: Request) -> dict:
    """Guide progress and studio settings, stored as a private m-stash record of this member's."""
    return request.app.state.auth.get_prefs(session_token(request)) if session_token(request) else {}


@app.put("/api/prefs")
async def put_prefs(request: Request) -> dict:
    prefs = await read_json(request, Prefs)
    if not session_token(request):
        return prefs.model_dump()
    saved = await run_in_threadpool(request.app.state.auth.put_prefs, session_token(request), prefs.model_dump())
    return {"guide": saved.get("guide", [])}


@app.post("/api/library/demo")
async def copy_demo(request: Request) -> dict:
    """Start from the demo library: a private copy (assets, versions, sparks) that's yours to change."""
    mine = assets(request)
    have = await run_in_threadpool(mine.counts)
    if have["assets"]:
        raise HTTPException(409, "Your library already has work in it, so the demo would get mixed in.")
    copied = await run_in_threadpool(mine.copy_library, DEMO_OWNER)
    if not copied.get("assets"):
        raise HTTPException(404, "There's no demo library on this server yet. Run the demo seed.")
    return {"copied": copied, "library": await run_in_threadpool(mine.counts)}


@app.post("/api/library/starter")
async def add_starter(request: Request) -> dict:
    """The starter pack: ready-made assets copied into your library with their search vectors (no new AI calls)."""
    mine = assets(request)
    added = await run_in_threadpool(mine.add_starter, DEMO_OWNER)
    return {"added": added, "library": await run_in_threadpool(mine.counts)}


@app.delete("/api/library")
async def clear_library(request: Request) -> dict:
    """Clear every asset, version, spark, and raster from your personal library."""
    mine = assets(request)
    removed = await run_in_threadpool(mine.clear_library)
    return {"removed": removed, "library": await run_in_threadpool(mine.counts)}


@app.get("/api/catalog")
def list_catalog(request: Request) -> dict:
    """Pre-baked starter assets ready to preview, remix on canvas, or import into your personal library."""
    imported = assets(request).imported_catalog()
    return {"items": [prebaked_summary(item, imported_id=imported.get(item["slug"])) for item in PREBAKED]}


@app.get("/api/catalog/{slug}")
def get_catalog_item(slug: str = Path_(pattern=r"^[a-z0-9-]+$")) -> dict:
    """Full layered definition of a pre-baked asset so artists can open or remix it directly on canvas."""
    item = PREBAKED_BY_SLUG.get(slug)
    if item is None:
        raise HTTPException(404, "Starter asset not found.")
    return item


@app.get("/api/catalog/{slug}/image")
def get_catalog_image(slug: str = Path_(pattern=r"^[a-z0-9-]+$")) -> Response:
    png = prebaked_png(slug)
    if png is None:
        raise HTTPException(404, "Starter asset not found.")
    return Response(png, media_type="image/png", headers={"Cache-Control": "public, max-age=86400"})


@app.post("/api/catalog/import")
async def import_catalog(request: Request) -> dict:
    """Import one or more pre-baked starter assets into your library (embedded four ways by Voyage)."""
    body = await read_json(request, CatalogImportRequest)
    items = PREBAKED if body.all else [PREBAKED_BY_SLUG[s] for s in dict.fromkeys(body.slugs) if s in PREBAKED_BY_SLUG]
    if not items:
        raise HTTPException(404, "No matching starter assets found.")
    mine = assets(request)
    imported = await run_in_threadpool(mine.import_prebaked, items)
    return {"imported": imported, "library": await run_in_threadpool(mine.counts)}


async def auto_describe(request: Request, doc, title: str):
    """Assets describe and tag themselves: whatever the artist left blank, Gemini writes from the picture, so every
    save is findable by plain words (and its meaning and tags views have something to embed). What the artist
    wrote is kept. A failure never blocks the save."""
    if doc.tags and doc.description.strip():
        return doc, "provided"
    try:
        meta = await run_in_threadpool(
            request.app.state.ai.describe,
            TagRequest(title=title[:120], description=doc.description, layers=doc.layers),
        )
    except (GeminiError, AIError) as exc:
        logger.warning("Auto-describing skipped (%s)", type(exc).__name__)
        return doc, "unavailable"
    update = {}
    if not doc.tags and meta["tags"]:
        update["tags"] = meta["tags"]
    if not doc.description.strip() and meta["description"]:
        update["description"] = meta["description"]
    return doc.model_copy(update=update), "auto" if update else "unavailable"


@app.post("/api/describe")
async def describe(request: Request) -> dict:
    """A description and tags for the drawing on the canvas, written by Gemini (nothing is saved)."""
    tag_request = await read_json(request, TagRequest)
    return await run_in_threadpool(request.app.state.ai.describe, tag_request)


# ---------------------------------------------------------------- AI: inspiration and help, never the artist's replacement
def spark_png(data_url: str) -> bytes:
    return base64.b64decode(data_url.split(",", 1)[1])


@app.post("/api/sparks/idea")
async def spark_idea(request: Request) -> dict:
    """AI Spark: artist's block? One fresh prompt that fits the canvas and the library (or a pattern Voyage found)."""
    body = await read_json(request, IdeaRequest)
    mine = assets(request)
    library = await run_in_threadpool(mine.library_context)
    idea = await run_in_threadpool(request.app.state.ai.idea, body, library)
    spark = await run_in_threadpool(lambda: mine.add_spark("idea", idea["prompt"], note=idea["rule"], why=idea["why"], rule=idea["rule"]))
    return {**idea, "spark_id": spark["id"]}


@app.post("/api/sparks/sketch")
async def spark_sketch(request: Request) -> dict:
    """A blue-pencil start for a spark: simple strokes on their own faint layer. A preview; never auto-applied."""
    sketch = await read_json(request, SketchRequest)
    return await run_in_threadpool(request.app.state.ai.sketch, sketch)


@app.post("/api/sparks/reference")
async def spark_reference(request: Request) -> dict:
    """AI Reference: a part the artist needs ("a left fist"), drawn in the style of their layer. A preview."""
    body = await read_json(request, ReferenceRequest)
    result = await run_in_threadpool(request.app.state.ai.reference, body)
    spark = await run_in_threadpool(lambda: assets(request).add_spark("reference", body.prompt, note=result["note"], png=spark_png(result["image"])))
    return {**result, "spark_id": spark["id"]}


@app.post("/api/sparks/moment")
async def spark_moment(request: Request) -> dict:
    """AI Moment: the drawing, untouched, inside an AI backdrop or situation. A preview."""
    body = await read_json(request, MomentRequest)
    result = await run_in_threadpool(request.app.state.ai.moment, body)
    spark = await run_in_threadpool(lambda: assets(request).add_spark("moment", body.prompt, note=result["note"], png=spark_png(result["image"])))
    return {**result, "spark_id": spark["id"]}


@app.post("/api/sparks/refine")
async def spark_refine(request: Request) -> dict:
    """One layer refined by editing the artist's strokes (kept verbatim) plus a few AI strokes. A preview."""
    refine = await read_json(request, RefineRequest)
    return await run_in_threadpool(request.app.state.ai.refine, refine)


@app.post("/api/sketch/photo")
async def photo_sketch_layer(request: Request) -> dict:
    """Convert an uploaded picture into a monochrome B&W pencil-sketch raster layer (filter or AI)."""
    body = await read_json(request, PhotoSketchRequest, MAX_SEARCH_BODY)
    picture = query_picture(body.image)
    if body.mode == "ai":
        user = getattr(request.state, "user", None)
        if user and AI_BUDGET.exhausted(request.state.owner):
            wait = AI_BUDGET.meter.retry_after(request.state.owner)
            raise HTTPException(429, f"AI draft limit reached for this hour. Try again in {wait_text(wait)}, or use the instant Pencil filter.")
        sketch_rgb = await run_in_threadpool(request.app.state.ai.photo_sketch, picture)
        sketch_rgba = await run_in_threadpool(ingest.white_paper_to_alpha, sketch_rgb, body.strength)
        if user:
            AI_BUDGET.meter.record(request.state.owner)
    else:
        sketch_rgba = await run_in_threadpool(ingest.pencil_sketch, picture, body.strength)
    mine = assets(request)
    raster_id = await run_in_threadpool(mine.put_raster, sketch_rgba)
    fit = min(CANVAS_WIDTH / sketch_rgba.width, CANVAS_HEIGHT / sketch_rgba.height)
    w, h = sketch_rgba.width * fit / CANVAS_WIDTH, sketch_rgba.height * fit / CANVAS_HEIGHT
    x, y = (1.0 - w) / 2, (1.0 - h) / 2
    title = (" ".join(body.name.split()) or "Photo sketch")[:31]
    return {
        "mode": body.mode,
        "layer": {
            "name": f"Pencil \u00b7 {title}"[:40],
            "visible": True,
            "opacity": 0.72,
            "strokes": [],
            "raster": {"id": raster_id, "x": round(x, 5), "y": round(y, 5), "w": round(w, 5), "h": round(h, 5)},
        },
    }


@app.get("/api/sparks/{spark_id}/image")
def spark_image(request: Request, spark_id: UUID) -> Response:
    png = assets(request).spark_png(str(spark_id))
    if png is None:
        raise HTTPException(404, "Spark not found.")
    return Response(base64.b64decode(png), media_type="image/png", headers={"Cache-Control": "private, max-age=86400"})


@app.delete("/api/sparks/{spark_id}", status_code=204)
def delete_spark(request: Request, spark_id: UUID) -> Response:
    assets(request).delete_spark(str(spark_id))
    return Response(status_code=204)


@app.get("/api/patterns")
def library_patterns(request: Request) -> dict:
    """What Voyage notices across the library: twins, look-alikes with different meanings, one idea drawn two ways,
    themes and their gaps, loners. Compares the vectors every asset already has: zero embeddings."""
    return assets(request).patterns()


def query_picture(data_url: str) -> PILImage.Image:
    """A reference picture from the studio (a photo, a scan, someone else's sketch), checked and flattened on white."""
    try:
        picture = PILImage.open(io.BytesIO(base64.b64decode(data_url.split(",", 1)[1], validate=True)))
        picture.load()
    except (ValueError, OSError, UnidentifiedImageError) as exc:
        raise HTTPException(422, "That picture couldn't be read. Try a PNG, JPEG, or WebP.") from exc
    if picture.width * picture.height > 16_000_000:
        raise HTTPException(422, "That picture is too large.")
    picture.thumbnail((1024, 1024))
    flat = PILImage.new("RGB", picture.size, "white")
    flat.paste(picture.convert("RGBA"), mask=picture.convert("RGBA").getchannel("A"))
    return flat


@app.post("/api/assets/search")
async def search_perspectives(request: Request) -> dict:
    """One query, every perspective. Words, a sketch, and a reference picture (any mix) become ONE interleaved
    Voyage embedding, searched against each asset's four vectors (whole, look, meaning, tags) and blended with
    reciprocal rank fusion. Or pass ``asset_id``: its own stored vectors are the query, view for view (no embedding)."""
    body = await read_json(request, AssetSearch, MAX_SEARCH_BODY)
    mine = assets(request)
    where = mine.filters(body.type, hand_min=body.hand_min, color=body.color)
    if body.asset_id:
        return await run_in_threadpool(lambda: mine.perspectives(asset_id=body.asset_id, where=where, limit=body.limit))
    inputs: list = []
    kinds = []
    visible = [layer for layer in body.layers if layer.visible]
    if body.layers:
        inputs.append(ink_crop(visible)[0])
        kinds.append("sketch")
    if body.image:
        inputs.append(query_picture(body.image))
        kinds.append("picture")
    if body.text:
        inputs.append(body.text)
        kinds.append("words")
    found = await run_in_threadpool(lambda: mine.perspectives(inputs=inputs, where=where, limit=body.limit))
    return {**found, "query": kinds}


# ---------------------------------------------------------------- assets
def png_response(record: dict) -> Response:
    return Response(base64.b64decode(record["png"]), media_type="image/png",
                    headers={"Cache-Control": "private, max-age=3600"})


def editable(record: dict, *fields: str) -> dict:
    return {"id": record["id"], **{field: record.get(field) for field in fields}, "layers": record["layers"],
            "history": record.get("history", [])}


@app.post("/api/assets", status_code=201)
async def create_asset(request: Request) -> dict:
    """Save a reusable asset (version 1). A blank description or tags are written by AI from the picture."""
    asset = await read_json(request, Asset)
    asset, status = await auto_describe(request, asset, asset.name)
    return {**await run_in_threadpool(assets(request).save_asset, asset), "tags_status": status}


@app.put("/api/assets/{asset_id}")
async def update_asset(request: Request, asset_id: UUID) -> dict:
    """Save a new version of an asset (every version is kept, and exportable)."""
    asset = await read_json(request, Asset)
    asset, status = await auto_describe(request, asset, asset.name)
    saved = await run_in_threadpool(assets(request).save_asset, asset, str(asset_id))
    return {**saved, "tags_status": status}


# ---------------------------------------------------------------- ingest: Underdraw as the asset brain beside your tools
@app.exception_handler(ingest.IngestError)
async def ingest_error(request: Request, exc: ingest.IngestError) -> JSONResponse:
    return JSONResponse(status_code=422, content={"detail": str(exc)})


@app.get("/api/rasters/{raster_id}")
def raster(request: Request, raster_id: str = Path_(pattern=RASTER_ID)) -> Response:
    """An imported layer's pixels. Content-addressed, so a browser can keep it forever."""
    data = assets(request).raster_png(raster_id)
    if data is None:
        raise HTTPException(404, "Layer pixels not found.")
    return Response(data, media_type="image/png", headers={"Cache-Control": "private, max-age=31536000, immutable"})


@app.post("/api/rasters", status_code=201)
async def upload_raster(request: Request) -> dict:
    """Store a transparent cutout PNG (e.g. from Magic Extract) once per owner by SHA-256."""
    body = await read_json(request, RasterUploadRequest, MAX_SEARCH_BODY)
    encoded = body.image.split(",", 1)[1]
    try:
        picture = PILImage.open(io.BytesIO(base64.b64decode(encoded)))
        picture.load()
    except (ValueError, OSError, UnidentifiedImageError) as exc:
        raise HTTPException(422, "That cutout couldn't be read as an image.") from exc
    if picture.width * picture.height > 16_000_000:
        raise HTTPException(422, "That cutout is too large.")
    picture = picture.convert("RGBA")
    picture.thumbnail((2048, 2048), PILImage.LANCZOS)
    raster_id = await run_in_threadpool(assets(request).put_raster, picture)
    return {"id": raster_id, "width": picture.width, "height": picture.height}


@app.post("/api/import", status_code=201)
async def import_file(request: Request) -> dict:
    """Bring in a file from the artist's own tools (PSD, OpenRaster, PNG, JPEG, WebP) as an asset, every layer's pixels
    exactly as painted: named, described, embedded four ways, and searchable. Send the raw file as the body and its name
    in ``X-Filename``. The same file name again makes the asset's next version (``status: "version"``), keeping the
    layers drawn in Underdraw on top; an unchanged file changes nothing (``status: "unchanged"``)."""
    filename = urllib.parse.unquote(request.headers.get("x-filename", "")).replace("/", "_").replace("\\", "_").strip()[:200] or "artwork"
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > ingest.MAX_FILE:
            raise HTTPException(413, f"That file is over {ingest.MAX_FILE // (1024 * 1024)} MB.")
    parsed = await run_in_threadpool(ingest.read, filename, bytes(body))
    mine = assets(request)
    layers = await run_in_threadpool(mine.ingest_layers, parsed)
    previous = await run_in_threadpool(mine.find_imported, filename)
    source = ImportSource(file=filename, format=parsed.format, width=parsed.width, height=parsed.height, layers=parsed.file_layers)
    report = {"format": parsed.format, "layers": len(layers), "file_layers": parsed.file_layers, "width": parsed.width, "height": parsed.height}
    stamp = datetime.now(timezone.utc).isoformat()
    detail = f"{filename}: {len(layers)} layer{'s' if len(layers) != 1 else ''} ({parsed.format.upper()}, {parsed.width}\u00d7{parsed.height})"
    if previous:
        if pixel_signature(previous["layers"]) == pixel_signature(layers):
            return {"status": "unchanged", "asset": asset_summary(previous), "imported": report}
        # Layers drawn in Underdraw (no imported pixels) stay, on top of the file's new pixels.
        kept = [Layer.model_validate(layer) for layer in previous["layers"] if not layer.get("raster")]
        stack = (layers + kept)[-MAX_LAYERS:]
        asset = Asset(name=previous["name"], type=previous["type"], description=previous.get("description", ""), tags=previous.get("tags", []),
                      layers=stack, source=source, history=[HistoryEvent(at=stamp, by="artist", action="Re-imported", detail=detail)])
        saved = await run_in_threadpool(mine.save_asset, asset, previous["id"])
        return {"status": "version", "asset": saved, "imported": {**report, "kept": len(kept)}}
    name = name_from_file(filename)
    meta = {"name": name, "type": "prop", "description": "", "tags": []}
    try:  # Gemini names (if the file name says nothing), types, describes, and tags it from the pixels
        meta = {**meta, **await run_in_threadpool(request.app.state.ai.describe, TagRequest(title=name, layers=layers))}
        meta["name"] = name or meta["name"]
    except (GeminiError, AIError) as exc:
        logger.warning("Describing an import skipped (%s)", type(exc).__name__)
    asset = Asset(name=(meta["name"] or "Imported artwork")[:80], type=meta["type"], description=meta["description"], tags=meta["tags"],
                  layers=layers, source=source, history=[HistoryEvent(at=stamp, by="artist", action="Imported", detail=detail)])
    saved = await run_in_threadpool(mine.save_asset, asset)
    return {"status": "new", "asset": saved, "imported": report}


@app.post("/api/assets/similar")
async def similar_assets(request: Request) -> dict:
    """Existing assets that look like this drawing (checked before saving a new asset)."""
    body = await read_json(request, LayersRequest)
    return {"items": await run_in_threadpool(assets(request).similar_to, body.layers)}


@app.get("/api/assets")
def list_assets(request: Request, q: str = Query(default="", max_length=500),
                type: str | None = Query(default=None), hand_min: float | None = Query(default=None, ge=0, le=1),
                color: str | None = Query(default=None, max_length=10)) -> dict:
    """Assets by words, or latest first; filter by type, by hand share (art math), and by color family."""
    if type and type not in ASSET_TYPES:
        raise HTTPException(422, f"type must be one of {', '.join(ASSET_TYPES)}.")
    return {"items": assets(request).list_assets(q.strip(), type, hand_min=hand_min, color=color)}


def find_asset(request: Request, asset_id: UUID) -> dict:
    record = assets(request).get_asset(str(asset_id))
    if record is None:
        raise HTTPException(404, "Asset not found.")
    return record


@app.get("/api/assets/{asset_id}")
def get_asset(request: Request, asset_id: UUID) -> dict:
    """The asset, editable, with its lineage (the asset it was varied from, and its variations)."""
    record = find_asset(request, asset_id)
    return {**editable(record, "name", "type", "description", "tags", "version", "origin", "stats", "created_at", "updated_at"),
            "family": assets(request).family(record), "sparks": record.get("sparks", [])}


@app.get("/api/assets/{asset_id}/similar")
def asset_similar(request: Request, asset_id: UUID) -> dict:
    """More like this, from every perspective: the asset's own stored vectors are the query (no new embedding)."""
    return assets(request).perspectives(asset_id=str(asset_id))


@app.get("/api/assets/{asset_id}/versions")
def asset_versions(request: Request, asset_id: UUID) -> dict:
    """Every saved version with its art math: the path from first doodle to finished asset."""
    find_asset(request, asset_id)
    return {"items": assets(request).asset_versions(str(asset_id))}


@app.get("/api/assets/{asset_id}/versions/{version}/image")
def asset_version_image(request: Request, asset_id: UUID, version: int) -> Response:
    png = assets(request).version_png(str(asset_id), version)
    if png is None:
        raise HTTPException(404, "Version not found.")
    return Response(base64.b64decode(png), media_type="image/png", headers={"Cache-Control": "private, max-age=86400"})


@app.get("/api/assets/{asset_id}/image")
def asset_image(request: Request, asset_id: UUID) -> Response:
    return png_response(find_asset(request, asset_id))


@app.post("/api/assets/{asset_id}/variations/plan")
async def plan_variations(request: Request, asset_id: UUID) -> dict:
    """Step 1 of variations: a short plan (name + brief per variation) the artist edits before anything is drawn."""
    plan = await read_json(request, VariationPlanRequest)
    asset = find_asset(request, asset_id)
    return {"items": await run_in_threadpool(request.app.state.ai.plan_variations, asset, plan)}


@app.post("/api/assets/{asset_id}/variations")
async def draw_variation(request: Request, asset_id: UUID) -> dict:
    """Step 2: one variation, drawn by editing the asset's own strokes. A preview; nothing is saved."""
    brief = await read_json(request, VariationRequest)
    asset = find_asset(request, asset_id)
    return await run_in_threadpool(request.app.state.ai.variation, asset, brief)


@app.patch("/api/assets/{asset_id}")
async def patch_asset_metadata(request: Request, asset_id: UUID) -> dict:
    """Rename, re-type, describe, or re-tag an asset without creating a new drawing version."""
    patch = await read_json(request, AssetMetadataUpdate)
    return await run_in_threadpool(assets(request).update_metadata, str(asset_id), patch)


@app.post("/api/assets/bulk-delete")
async def bulk_delete_assets(request: Request) -> dict:
    """Delete multiple selected assets and their saved versions."""
    body = await read_json(request, BulkDeleteRequest)
    mine = assets(request)
    deleted = await run_in_threadpool(mine.delete_many, body.ids)
    return {"deleted": deleted, "library": await run_in_threadpool(mine.counts)}


@app.post("/api/assets/bulk-organize")
async def bulk_organize_assets(request: Request) -> dict:
    """Update type or add tags across multiple selected assets."""
    body = await read_json(request, BulkOrganizeRequest)
    mine = assets(request)
    updated = await run_in_threadpool(lambda: mine.organize_many(body.ids, asset_type=body.type, add_tags=body.add_tags))
    return {"updated": updated}


@app.delete("/api/assets/{asset_id}", status_code=204)
def delete_asset(request: Request, asset_id: UUID) -> Response:
    """Delete an asset and its saved versions."""
    assets(request).delete_asset(str(asset_id))
    return Response(status_code=204)


# ---------------------------------------------------------------- export: into classic animation software
class ExportRequest(BaseModel):
    """Export the drawing on the canvas without saving it first."""
    model_config = {"extra": "forbid"}
    name: str = Field(default="Untitled", min_length=1, max_length=80)
    layers: list[Layer] = Field(min_length=1, max_length=MAX_LAYERS)


def export_response(fmt: str, layers: list[Layer], meta: dict, scale: float, trim: bool) -> Response:
    try:
        data, media, filename = export(fmt, layers, meta, scale=scale, trim=trim)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return Response(data, media_type=media, headers={
        "Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "private, no-store"})


EXPORT_FORMAT = "^(" + "|".join(FORMATS) + ")$"


@app.get("/api/assets/{asset_id}/export.{fmt}")
def export_asset(request: Request, asset_id: UUID, fmt: str = Path_(pattern=EXPORT_FORMAT), scale: float = Query(default=1, ge=0.25, le=4),
                 trim: bool = False, version: int | None = Query(default=None, ge=1)) -> Response:
    """The asset as SVG (vector layers), PSD (layered raster), ORA (OpenRaster), PNG (transparent), or a ZIP of all of
    them plus per-layer PNGs, the native strokes, and metadata. ``version`` exports any saved version."""
    record = find_asset(request, asset_id)
    layers = record["layers"]
    if version and version != record["version"]:
        layers = assets(request).version_layers(str(asset_id), version)
        if layers is None:
            raise HTTPException(404, "Version not found.")
    meta = {key: record.get(key) for key in ("id", "name", "type", "description", "tags", "stats", "origin", "history")}
    meta["version"] = version or record["version"]
    return export_response(fmt, [Layer.model_validate(layer) for layer in layers], meta, scale, trim)


@app.post("/api/export/{fmt}")
async def export_canvas(request: Request, fmt: str = Path_(pattern=EXPORT_FORMAT), scale: float = Query(default=1, ge=0.25, le=4),
                        trim: bool = False) -> Response:
    """Export what's on the canvas right now (no save, no AI, no embedding)."""
    body = await read_json(request, ExportRequest)
    return await run_in_threadpool(export_response, fmt, body.layers, {"name": body.name}, scale, trim)


# Revalidate the app shell on each load (cheap 304s via ETag) so upgrades never mix stale JS with new HTML.
REVALIDATE = {"Cache-Control": "no-cache"}


def public_origin(request: Request) -> str:
    """Where this app lives, for link previews (crawlers need absolute URLs)."""
    configured = os.environ.get("PUBLIC_URL") or os.environ.get("RENDER_EXTERNAL_URL")  # Render sets the latter
    if configured:
        return configured.rstrip("/")
    host = (request.headers.get("x-forwarded-host") if TRUST_PROXY else None) or request.headers.get("host", "localhost")
    return f"{'https' if is_https(request) else 'http'}://{host.split(',')[0].strip()}"


@app.api_route("/", methods=["GET", "HEAD"], include_in_schema=False)
@app.api_route("/studio", methods=["GET", "HEAD"], include_in_schema=False)
def studio(request: Request) -> HTMLResponse:
    page = (ROOT / "studio.html").read_text(encoding="utf-8")
    page = page.replace("<!--MSTASH_EMBED-->", mstash_embed(request.app.state.auth.config()))
    return HTMLResponse(page.replace("__ORIGIN__", html.escape(public_origin(request), quote=True)), headers=REVALIDATE)


def mstash_embed(config: dict) -> str:
    """The m-stash browser client (window.mStash) for the same app the server verifies tokens against."""
    if config.get("mode") != "mstash":
        return ""
    src = html.escape(f"{config['api']}/mstash-embed.js", quote=True)
    return f'<script src="{src}" data-app-key="{html.escape(config["app"], quote=True)}" defer></script>'


@app.get("/robots.txt", include_in_schema=False)
def robots(request: Request) -> Response:
    """Crawl the front door; the API stays out of search results."""
    body = f"User-agent: *\nAllow: /$\nDisallow: /api/\nSitemap: {public_origin(request)}/sitemap.xml\n"
    return Response(body, media_type="text/plain", headers={"Cache-Control": "public, max-age=86400"})


@app.get("/sitemap.xml", include_in_schema=False)
def sitemap(request: Request) -> Response:
    origin = html.escape(public_origin(request), quote=True)
    body = ('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
            f'<url><loc>{origin}/</loc><changefreq>weekly</changefreq></url></urlset>\n')
    return Response(body, media_type="application/xml", headers={"Cache-Control": "public, max-age=86400"})


@app.get("/og.png", include_in_schema=False)
def social_card() -> FileResponse:
    return FileResponse(ROOT / "og.png", media_type="image/png", headers={"Cache-Control": "public, max-age=86400"})


# The installable app: manifest, icons, and a service worker that caches only the app shell (never /api/).
APP_ICONS = {"icon-192.png", "icon-512.png", "maskable-512.png", "apple-touch-icon.png"}


@app.get("/manifest.webmanifest", include_in_schema=False)
def web_manifest() -> FileResponse:
    return FileResponse(ROOT / "manifest.webmanifest", media_type="application/manifest+json", headers=REVALIDATE)


@app.get("/sw.js", include_in_schema=False)
def service_worker() -> FileResponse:
    return FileResponse(ROOT / "sw.js", media_type="text/javascript", headers={**REVALIDATE, "Service-Worker-Allowed": "/"})


@app.get("/apple-touch-icon.png", include_in_schema=False)
@app.get("/icons/{name}", include_in_schema=False)
def app_icon(name: str = "apple-touch-icon.png") -> FileResponse:
    if name not in APP_ICONS:
        raise HTTPException(404, "No such icon.")
    return FileResponse(ROOT / "icons" / name, media_type="image/png", headers={"Cache-Control": "public, max-age=604800"})


@app.get("/studio.js", include_in_schema=False)
def studio_script() -> FileResponse:
    return FileResponse(ROOT / "studio.js", media_type="text/javascript", headers=REVALIDATE)


@app.get("/js/{name}", include_in_schema=False)
def studio_module(name: str = Path_(pattern=r"^[a-z0-9-]+\.js$")) -> FileResponse:
    path = ROOT / "js" / name
    if not path.is_file():
        raise HTTPException(404, "No such module.")
    return FileResponse(path, media_type="text/javascript", headers=REVALIDATE)


@app.get("/studio.css", include_in_schema=False)
def studio_styles() -> FileResponse:
    return FileResponse(ROOT / "studio.css", media_type="text/css", headers=REVALIDATE)
