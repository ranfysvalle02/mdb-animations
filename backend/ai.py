"""Gemini as the artist's assistant, never their replacement: opt-in drafts that stay previews until kept.

- Spark: one prompt to break artist's block (the artist draws it; a blue-pencil start is optional).
- Reference: a part the artist needs ("a left fist"), drawn in the style of their layer as a side-by-side sheet (never traced).
- Moment: the artist's drawing, untouched, inside an AI backdrop or situation.
- Refine: a plan of edits that studio code applies to the artist's own strokes (single layer or non-destructive multi-layer combine).
- Photo sketch: converts an uploaded image into a monochrome B&W graphite pencil sketch on white paper.
- Describe: a name, description, and tags written from the picture, so every asset is findable by Voyage search.
"""

import base64
import io
import math
import os
import random
import re
from collections import Counter

from google import genai
from google.genai import errors as genai_errors
from google.genai import types
from PIL import Image as PILImage, ImageChops, ImageDraw, ImageFilter
from pydantic import BaseModel

from backend.library import CANVAS_HEIGHT, CANVAS_WIDTH, ink_crop, on_paper, png_bytes, render_image, render_sheet
from backend.models import (
    ASSET_TYPES, MAX_POINTS, MAX_STROKES, IdeaRequest, Layer, MomentRequest, ReferenceRequest, RefineRequest, SketchRequest, Stroke,
    TagRequest, VariationPlanRequest, VariationRequest, clean_tags,
)

HEX = re.compile(r"^#[0-9a-fA-F]{6}$")
MAX_SKETCH_STROKES = 40
# Animators rough out in light blue pencil, then ink over it: the AI draft reads as scaffolding, not art.
BLUE_PENCIL = "#4f8fe6"
MAX_MODEL_POINTS = 80
STEP_PX = 3.0
MAX_STROKE_POINTS = 600
VARIATION_SOURCE_POINTS = 1600  # what the model reads: the artist's strokes, simplified just enough to fit
MAX_VARIATION_STROKES = 80
MAX_VARIATION_POINTS = 160


# AI Spark leans one way or another each time, so ten taps give ten different doors in (not ten "a cute cat").
SPARK_ANGLES = (
    "a character with a secret", "an everyday object with a personality", "a creature that shouldn't exist",
    "a place that tells a story", "a prop a hero would carry", "a tiny moment of emotion", "a mash-up of two animals",
    "a costume or disguise", "a vehicle nobody has built", "a pose that shows a feeling", "something seen from a strange angle",
    "a villain who is having a nice day", "a sidekick", "a piece of weather", "food with a job",
)
SPARK_RULES = (
    "Draw the first line without lifting your pen.", "Only three colors.", "Twelve strokes or fewer.",
    "Start with one big shape.", "Exaggerate one feature.", "No erasing: every mark stays.",
    "Draw the silhouette first, then the details.", "Two minutes, then stop.", "Draw it, then draw it again from the side.",
)
MOMENT_PAD = 17  # 1000x650 sits inside a 3:2 (1000x667) frame for the image model, then is cropped back out


class AIError(Exception):
    """Gemini answered, but without a usable suggestion."""


class AIUnavailable(AIError):
    """Gemini could not be reached (timeout, DNS, dropped connection)."""


class _Point(BaseModel):
    x: float
    y: float


class _Stroke(BaseModel):
    color: str
    width: float
    points: list[_Point]


# Bounds are enforced after generation: nested schema limits exceed Gemini's constraint budget.
class _StrokeSpark(BaseModel):
    note: str
    strokes: list[_Stroke]


# Words about the medium, not the subject: "Fox Sketch" is a fox.
MEDIUM_WORDS = {"sketch", "sketches", "drawing", "doodle", "doodles", "illustration", "lineart", "scribble"}


class _Described(BaseModel):
    name: str
    kind: str
    description: str
    tags: list[str]


class _Idea(BaseModel):
    prompt: str
    rule: str
    why: str


class _PlanItem(BaseModel):
    name: str
    brief: str


class _Plan(BaseModel):
    items: list[_PlanItem]


class _VarStroke(BaseModel):
    color: str
    width: float
    fill: str
    points: list[_Point]


class _Variation(BaseModel):
    note: str
    keep: list[int]
    strokes: list[_VarStroke]


class _Edit(BaseModel):
    op: str
    strokes: list[int]
    scale: float
    rotate: float
    dx: float
    dy: float


class _RefinePlan(BaseModel):
    note: str
    edits: list[_Edit]
    add: list[_VarStroke]


# Refine is a plan of edits the studio's code applies exactly (js/ai-flows.js applyEdits): the model decides *what*
# each stroke should become, never draws coordinates for a stroke the artist already drew.
REFINE_OPS = ("smooth", "line", "curve", "circle", "ellipse", "close", "delete", "transform")
MAX_REFINE_EDITS = 40
MAX_REFINE_ADDS = 12


def simplify(points: list[tuple[float, float]], epsilon: float) -> list[tuple[float, float]]:
    """Ramer-Douglas-Peucker: drop points that sit within ``epsilon`` px of the line through their neighbors."""
    if len(points) < 3:
        return points
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        start, end = stack.pop()
        (ax, ay), (bx, by) = points[start], points[end]
        length = math.hypot(bx - ax, by - ay)
        best, index = 0.0, None
        for i in range(start + 1, end):
            px, py = points[i]
            distance = (abs((bx - ax) * (ay - py) - (ax - px) * (by - ay)) / length if length
                        else math.hypot(px - ax, py - ay))
            if distance > best:
                best, index = distance, i
        if index is not None and best > epsilon:
            keep[index] = True
            stack += [(start, index), (index, end)]
    return [point for point, kept in zip(points, keep) if kept]


def source_strokes(layers: list[Layer]) -> list[Stroke]:
    """An asset's visible strokes, bottom layer first: what a variation starts from (like placing it)."""
    return [stroke for layer in layers if layer.visible for stroke in layer.strokes]


def encode_strokes(strokes: list[Stroke]) -> str:
    """The artist's ink as numbered polylines in canvas pixels, compact enough for the model to read whole."""
    epsilon = 1.0
    while True:
        lines, total = [], 0
        for index, stroke in enumerate(strokes):
            if stroke.erase:
                continue
            pixels = [(p.x * CANVAS_WIDTH, p.y * CANVAS_HEIGHT) for p in stroke.points]
            pixels = simplify(pixels, epsilon)
            total += len(pixels)
            pressure = sum(p.pressure for p in stroke.points) / len(stroke.points)
            width = round(stroke.width * (0.25 + pressure), 1)  # the width as rendered
            fill = f" fill {stroke.fill}" if stroke.fill else ""
            coords = " ".join(f"{round(x)},{round(y)}" for x, y in pixels)
            lines.append(f"S{index} color {stroke.color.lower()} width {width}{fill} points {coords}")
        if total <= VARIATION_SOURCE_POINTS or epsilon > 12:
            return "\n".join(lines)
        epsilon *= 1.6


def apply_variation(strokes: list[Stroke], result: "_Variation") -> tuple[list[dict], int, int]:
    """Kept source strokes stay byte-for-byte the artist's (in their original order, erasers always kept);
    the model's new strokes follow, marked as AI. Returns (strokes, kept, added)."""
    keep = {i for i in result.keep if 0 <= i < len(strokes)}
    out = [stroke.model_dump() for i, stroke in enumerate(strokes) if stroke.erase or i in keep]
    kept = sum(1 for i in keep if not strokes[i].erase)
    budget_strokes = MAX_STROKES - len(out)
    seq = max((stroke.seq or 0 for stroke in strokes), default=0)  # AI additions replay after the artist's strokes
    budget_points = MAX_POINTS - sum(len(stroke["points"]) for stroke in out)
    added = 0
    for item in result.strokes[:min(MAX_VARIATION_STROKES, budget_strokes)]:
        points = [{"x": min(1.0, max(0.0, p.x / CANVAS_WIDTH)), "y": min(1.0, max(0.0, p.y / CANVAS_HEIGHT)),
                   "pressure": 0.75}
                  for p in item.points[:MAX_VARIATION_POINTS] if math.isfinite(p.x) and math.isfinite(p.y)]
        if not points or len(points) > budget_points:
            continue
        width = item.width if math.isfinite(item.width) else 4
        out.append(Stroke(
            color=(item.color if HEX.match(item.color or "") else "#1f2937").lower(),
            width=min(40, max(1, width)), points=points,
            fill=item.fill.lower() if HEX.match(item.fill or "") else None, ai=True, seq=seq + added + 1,
        ).model_dump())
        budget_points -= len(points)
        added += 1
    return out, kept, added


def tag_strokes(picture: "PILImage.Image", strokes: list[Stroke], indices: list[int]) -> None:
    """Number each stroke on the picture (a violet tag at its middle), so the model can say which is which."""
    pen = ImageDraw.Draw(picture)
    for i in indices:
        pts = strokes[i].points
        p = pts[len(pts) // 2]
        x, y = p.x * CANVAS_WIDTH, p.y * CANVAS_HEIGHT
        pen.rectangle((x - 2, y - 7, x + 7 * len(str(i)) + 2, y + 7), fill="#6d28d9")
        pen.text((x, y - 6), str(i), fill="#ffffff")


def palette(layers: list[Layer], box: tuple[int, int, int, int]) -> list[tuple[str, int]]:
    """Most common (color, width) pairs of visible ink inside the region, to keep the artist's style."""
    strokes = [s for layer in layers if layer.visible for s in layer.strokes if not s.erase]
    left, top, right, bottom = box
    counts: Counter[tuple[str, int]] = Counter()
    for stroke in strokes:
        for point in stroke.points:
            if left <= point.x * CANVAS_WIDTH <= right and top <= point.y * CANVAS_HEIGHT <= bottom:
                counts[(stroke.color.lower(), round(stroke.width))] += 1
    if not counts:
        for stroke in strokes:
            counts[(stroke.color.lower(), round(stroke.width))] += len(stroke.points)
    return [pair for pair, _ in counts.most_common(4)]


def smooth(points: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """Catmull-Rom through the model's sparse points, sampled about every 3 px."""
    if len(points) < 2:
        return points
    padded = [points[0], *points, points[-1]]
    out = [points[0]]
    for i in range(1, len(padded) - 2):
        p0, p1, p2, p3 = padded[i - 1], padded[i], padded[i + 1], padded[i + 2]
        steps = max(1, math.ceil(math.dist(p1, p2) / STEP_PX))
        for step in range(1, steps + 1):
            t = step / steps
            t2, t3 = t * t, t * t * t
            out.append(tuple(
                0.5 * (2 * p1[k] + (-p0[k] + p2[k]) * t + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2
                       + (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t3)
                for k in (0, 1)
            ))
    if len(out) > MAX_STROKE_POINTS:
        stride = math.ceil(len(out) / MAX_STROKE_POINTS)
        out = out[::stride] + [out[-1]]
    return out


def to_canvas_strokes(raw: list[_Stroke], box: tuple[int, int, int, int],
                      fallback: tuple[str, int], *, max_strokes: int = MAX_SKETCH_STROKES,
                      color: str | None = None) -> list[dict]:
    """Map box-local model output onto the canvas, smoothed and validated."""
    left, top, right, bottom = box
    strokes = []
    for item in raw[:max_strokes]:
        pixels = [
            (left + min(1, max(0, p.x)) * (right - left), top + min(1, max(0, p.y)) * (bottom - top))
            for p in item.points[:MAX_MODEL_POINTS]
            if math.isfinite(p.x) and math.isfinite(p.y)
        ]
        if not pixels:
            continue
        ink = color or (item.color if HEX.match(item.color or "") else fallback[0])
        width = item.width if math.isfinite(item.width) else fallback[1]
        stroke = Stroke(
            color=ink.lower(),
            width=min(40, max(1, width)),
            # pressure 0.75 renders at exactly the stated width (width * (0.25 + pressure)).
            # The spline can overshoot sharp turns; keep every point inside the selection.
            points=[{"x": min(right, max(left, x)) / CANVAS_WIDTH, "y": min(bottom, max(top, y)) / CANVAS_HEIGHT,
                     "pressure": 0.75} for x, y in smooth(pixels)],
            ai=True,
        )
        strokes.append(stroke.model_dump())
    return strokes


def data_url(image: PILImage.Image) -> str:
    return f"data:image/png;base64,{base64.b64encode(png_bytes(image)).decode('ascii')}"


def silhouette(sheet: PILImage.Image, grow: int = 9) -> PILImage.Image:
    """The drawing's footprint (ink, slightly grown, with its enclosed areas filled): where a backdrop must not draw."""
    ink = sheet.getchannel("A").point(lambda value: 255 if value > 24 else 0).filter(ImageFilter.MaxFilter(grow))
    outside = ink.copy()
    ImageDraw.floodfill(outside, (0, 0), 128)
    # Paper reachable from the corner stays paper; ink and the paper it encloses are the silhouette.
    for corner in ((outside.width - 1, 0), (0, outside.height - 1), (outside.width - 1, outside.height - 1)):
        if outside.getpixel(corner) == 0:
            ImageDraw.floodfill(outside, corner, 128)
    return ImageChops.invert(outside.point(lambda value: 255 if value == 128 else 0))


class Sparks:
    def __init__(self) -> None:
        key = os.environ.get("GEMINI_API_KEY")
        if not key:
            raise AIError("Set GEMINI_API_KEY to enable sparks and auto-tags.")
        self.client = genai.Client(api_key=key, http_options=types.HttpOptions(timeout=90_000))
        self.text_model = os.environ.get("GEMINI_TEXT_MODEL", "gemini-3.5-flash")
        self.image_model = os.environ.get("GEMINI_IMAGE_MODEL", "gemini-3.1-flash-image")

    def _generate(self, **kwargs):
        try:
            return self.client.models.generate_content(**kwargs)
        except genai_errors.APIError:
            raise
        except Exception as exc:
            # The SDK does not wrap transport errors (httpx, httpx2, or aiohttp, depending on install).
            raise AIUnavailable("Gemini is unreachable right now. Check your connection and try again.") from exc

    def _picture(self, contents: list, aspect: str = "1:1") -> PILImage.Image:
        response = self._generate(
            model=self.image_model, contents=contents,
            config=types.GenerateContentConfig(response_modalities=["IMAGE"], image_config=types.ImageConfig(aspect_ratio=aspect)),
        )
        data = next((part.inline_data.data for candidate in response.candidates or []
                     for part in (candidate.content.parts if candidate.content else []) or []
                     if part.inline_data and part.inline_data.data), None)
        if data is None:
            raise AIError("Gemini returned no picture. Try other words.")
        return PILImage.open(io.BytesIO(data)).convert("RGB")

    def _json(self, contents: list, schema: type[BaseModel]) -> BaseModel:
        response = self._generate(
            model=self.text_model, contents=contents,
            config=types.GenerateContentConfig(
                response_mime_type="application/json", response_schema=schema,
                thinking_config=types.ThinkingConfig(thinking_level="low"),
            ),
        )
        if not isinstance(response.parsed, schema):
            raise AIError("Gemini returned no suggestion. Try a different area or wording.")
        return response.parsed

    def describe(self, request: TagRequest) -> dict:
        """One call, two search handles: a plain-words description and tags, written from the picture itself."""
        image = png_bytes(render_image(request.layers))
        given = "; ".join(filter(None, [
            f'title "{request.title}"' if request.title else "",
            f'notes "{request.description}"' if request.description else "",
        ]))
        result = self._json([
            types.Part.from_bytes(data=image, mime_type="image/png"),
            "Describe this hand-drawn 2D artwork so the artist can find it later by searching in plain words. "
            "name: a short, specific name for what it is, 1-3 words in title case (e.g. 'Little Fox', 'Red Rocket', "
            "'Beach Sunset'); never words about the medium (sketch, drawing, doodle, line art). "
            "description: one or two short sentences (under 200 characters) saying what is drawn and how it "
            "looks: subject, pose or action, notable colors, setting, mood. Concrete and visual. Never mention the medium, the paper, a white "
            "or plain background, or that it is a drawing; no praise. kind: one of character, prop, environment (a place "
            "or backdrop), fx (an effect: smoke, fire, sparkles), other. tags: 3-8 short lowercase tags (1-2 words "
            "each) naming what is visible or happens: subjects, objects, animals, actions, scene, mood. Skip generic "
            "medium words (drawing, sketch, line art, doodle, illustration, minimalist, simple) unless the artist used them."
            + (f" The artist gave it {given}." if given else ""),
        ], _Described)
        description = " ".join(result.description.split())[:300]
        tags = clean_tags(result.tags)
        if not description and not tags:
            raise AIError("Gemini could not describe this drawing.")
        words = re.sub(r"[^\w' -]", "", re.sub(r"<[^>]*>", "", result.name)).split()
        name = " ".join(w for w in words if w.lower() not in MEDIUM_WORDS)[:40] or " ".join(words)[:40]
        kind = result.kind.strip().lower()
        return {"name": name, "type": kind if kind in ASSET_TYPES else "prop", "description": description, "tags": tags}

    def sketch(self, request: SketchRequest) -> dict:
        """A whole-canvas blue-pencil draft: simple, editable strokes the artist draws over (never final art)."""
        canvas = render_image(request.layers)
        context = ("The canvas already has the artist's drawing (shown). Compose around it; don't redraw it."
                   if any(layer.visible and layer.inked for layer in request.layers) else "The canvas is empty.")
        result = self._json([
            types.Part.from_bytes(data=png_bytes(canvas), mime_type="image/png"),
            f"You are an animator's assistant roughing out a starting point, like a light blue-pencil "
            f"construction sketch an artist will draw over and finish by hand. Sketch: {request.prompt}\n"
            f"{context} Use 8-{MAX_SKETCH_STROKES} simple strokes: big shapes, outlines, and placement lines, "
            f"no shading, hatching, or text. Each stroke is a polyline of 2-60 points in pen order, with "
            f"coordinates normalized to the image ((0,0) top-left, (1,1) bottom-right). Use width 3. "
            f"Also return a note (at most 10 words) naming what you sketched.",
        ], _StrokeSpark)
        strokes = to_canvas_strokes(result.strokes, (0, 0, CANVAS_WIDTH, CANVAS_HEIGHT), (BLUE_PENCIL, 3),
                                    max_strokes=MAX_SKETCH_STROKES, color=BLUE_PENCIL)
        if not strokes:
            raise AIError("Gemini couldn't sketch that. Try simpler words, like \"a house on a hill\".")
        return {"kind": "sketch", "note": result.note.strip()[:80], "prompt": request.prompt, "strokes": strokes}

    def idea(self, request: IdeaRequest, library: dict) -> dict:
        """AI Spark: one prompt to break artist's block. It builds on what's on the canvas, or on a pattern Voyage found in
        the library (``seed``), or on what the library lacks; the artist draws it (or asks for a blue-pencil start)."""
        inked = any(layer.visible and layer.inked for layer in request.layers)
        parts: list = []
        if inked:
            parts += [types.Part.from_bytes(data=png_bytes(render_image(request.layers)), mime_type="image/png"),
                      "That's the artist's canvas right now: build on it (what's next, what's missing, a twist), don't restart."]
        shelf = ", ".join(library.get("names", [])[:12])
        tags = ", ".join(library.get("tags", [])[:12])
        parts.append(
            "You are a creative partner for an artist with artist's block in a 2D drawing studio. Your job is to inspire, "
            "never to make the art: give ONE fresh, specific, fun drawing prompt they will draw by hand.\n"
            + (f"Start from this opportunity the artist's library suggests: {request.seed}\n" if request.seed else
               f"Lean toward: {random.choice(SPARK_ANGLES)}.\n")
            + (f"Their library already has: {shelf}. " if shelf else "Their library is empty: a first asset. ")
            + (f"Common tags: {tags}. " if tags else "")
            + "Prefer something that would make a reusable asset (a character, prop, or place) and that fits with what they have.\n"
            + (f'The canvas is titled "{request.title}". ' if request.title else "")
            + ("Never repeat or closely echo these earlier prompts: " + "; ".join(request.avoid) + ". " if request.avoid else "")
            + "prompt: an imperative under 14 words, starting with 'Draw' (e.g. 'Draw a fox mail carrier caught in the rain'). "
            "rule: one playful creative constraint under 10 words, or empty. why: under 16 words, why this fits their "
            "library or canvas (e.g. 'Your beach set has props but nobody to use them')."
        )
        result = self._json(parts, _Idea)
        prompt = " ".join(result.prompt.split()).strip()[:140]
        if len(prompt) < 6:
            raise AIError("Gemini had no spark this time. Tap again.")
        if not prompt.lower().startswith("draw"):
            prompt = f"Draw {prompt[0].lower()}{prompt[1:]}"
        rule = " ".join(result.rule.split()).strip()[:80] or random.choice(SPARK_RULES)
        return {"prompt": prompt.rstrip(".") + ".", "rule": rule, "why": " ".join(result.why.split())[:140],
                "seeded": bool(request.seed)}

    def reference(self, request: ReferenceRequest) -> dict:
        """AI Reference: the part the artist asked for, alone on white, in the style of their layer. The studio shows
        it side-by-side beside the canvas as a visual reference sheet, never traced over their drawing."""
        target = request.layers[request.target]
        crop = ink_crop([target.model_copy(update={"visible": True, "opacity": 1.0})])
        inks = palette([target], (0, 0, CANVAS_WIDTH, CANVAS_HEIGHT)) or [("#1f2937", 6)]
        about = f'"{request.title}"' if request.title else f'the layer "{target.name}"'
        parts = [
            "Image 1: the artist's whole drawing.",
            types.Part.from_bytes(data=png_bytes(render_image(request.layers)), mime_type="image/png"),
        ]
        if crop is not None:
            parts += ["Image 2: close-up of the layer they're working on.",
                      types.Part.from_bytes(data=png_bytes(crop[0]), mime_type="image/png")]
        parts.append(
            f"The artist is drawing {about} and needs a side-by-side reference: {request.prompt}. Draw ONLY that, large "
            "and centered on a clean pure white background, as a visual reference sheet they can look at while drawing. "
            f"Match their style closely: the same character design, proportions, line color and weight (their ink is {inks[0][0]}), "
            "level of detail, and flat colors, so it belongs to the same artwork. Nothing else: no unrelated body parts, "
            "no background scene, no text, no border."
        )
        picture = self._picture(parts)
        picture.thumbnail((768, 768), PILImage.LANCZOS)
        return {"note": f"Reference: {request.prompt}", "image": data_url(picture),
                "ink": {"color": inks[0][0], "width": inks[0][1]}}

    def photo_sketch(self, picture: PILImage.Image) -> PILImage.Image:
        """Transform an uploaded image into a monochrome black-and-white graphite pencil sketch on white paper."""
        pic = picture.copy()
        pic.thumbnail((1024, 1024), PILImage.LANCZOS)
        result = self._picture([
            types.Part.from_bytes(data=png_bytes(pic), mime_type="image/png"),
            "Convert this image into a clean, expressive black-and-white graphite pencil sketch on pure white paper. "
            "Preserve the exact composition, pose, proportions, and key details. Draw crisp dark charcoal/pencil line "
            "contours with light sketchy shading on an unmarked pure white background. Zero color, zero borders, zero text.",
        ])
        return result.resize(pic.size, PILImage.LANCZOS)

    def moment(self, request: MomentRequest) -> dict:
        """AI Moment: the drawing, untouched, inside an AI backdrop or situation. The artist's own pixels are pasted back
        over the result (so their lines stay authoritative), and the backdrop alone comes back for tracing into a layer."""
        visible = [layer for layer in request.layers if layer.visible]
        sheet = render_sheet(visible)
        framed = PILImage.new("RGB", (CANVAS_WIDTH, CANVAS_HEIGHT + 2 * MOMENT_PAD), "white")
        framed.paste(on_paper(sheet), (0, MOMENT_PAD))
        about = f' ("{request.title}")' if request.title else ""
        result = self._picture([
            types.Part.from_bytes(data=png_bytes(framed), mime_type="image/png"),
            f"This is an artist's hand-drawn 2D artwork{about} on white paper. Put it into a moment: {request.prompt}. "
            "Keep the artist's drawing exactly as it is: same position, same size, same lines and colors. Do not redraw, "
            "move, resize, or restyle it, and never copy or repeat it: it appears exactly once, where it already is, and "
            "nothing else in the scene looks like it. Around and behind it, draw only the setting and situation (places, "
            "props, weather, light) as a 2D cartoon background that matches its style: clean, bold dark outlines, flat "
            "colors, simple shapes, filling the whole frame. No other characters unless the moment asks for them. No "
            "text, no border, no frame.",
        ], aspect="3:2")
        result = result.resize(framed.size, PILImage.LANCZOS).crop((0, MOMENT_PAD, CANVAS_WIDTH, CANVAS_HEIGHT + MOMENT_PAD))
        mask = silhouette(sheet)
        backdrop = result.copy()
        backdrop.paste("white", mask=mask)
        picture = backdrop.convert("RGBA")
        picture.alpha_composite(sheet)
        return {"note": f"Moment: {request.prompt}", "image": data_url(picture.convert("RGB")), "backdrop": data_url(backdrop)}

    def refine(self, request: RefineRequest) -> dict:
        """One layer refined as a plan of edits (smooth this, make that a circle, scale those), which the studio
        applies with exact geometry to the artist's own strokes. New strokes only when the request asks for something new."""
        strokes = request.layers[request.target].strokes
        live = [i for i, stroke in enumerate(strokes) if not stroke.erase]
        picture = render_image(request.layers)
        tag_strokes(picture, strokes, live)
        rows = []
        for i in live:
            pts = [(p.x * CANVAS_WIDTH, p.y * CANVAS_HEIGHT) for p in strokes[i].points]
            xs, ys = [x for x, _ in pts], [y for _, y in pts]
            length = sum(math.dist(pts[k - 1], pts[k]) for k in range(1, len(pts)))
            gap = math.dist(pts[0], pts[-1])
            closed = len(pts) > 3 and gap < max(6.0, 0.12 * length)
            rows.append(f"S{i}: {strokes[i].color.lower()}{' filled' if strokes[i].fill else ''}, {len(pts)} points, "
                        f"{'closed' if closed else 'open'}, box {round(min(xs))},{round(min(ys))} to {round(max(xs))},{round(max(ys))}, "
                        f"length {round(length)}px, ends {round(gap)}px apart")
        result = self._json([
            "Image: the artist's canvas (1000x650). Each stroke of the layer to refine has its number on it (violet tag).",
            types.Part.from_bytes(data=png_bytes(picture), mime_type="image/png"),
            "The strokes of that layer:\n" + "\n".join(rows) + "\n\nTheir points (pixels):\n" + encode_strokes(strokes) + "\n\n"
            f"Refine this drawing{f' {request.title!r}' if request.title else ''}: {request.prompt}\n"
            "You do NOT redraw strokes. You return `edits`: operations that code applies exactly to the artist's own "
            "strokes. Each edit: op, strokes (the S numbers it applies to), scale, rotate, dx, dy. Ops:\n"
            "- smooth: steady a wobbly or jittery line, keeping its shape.\n"
            "- line: it is meant to be one straight line.\n"
            "- curve: it is meant to be one smooth arc (a smile, a brow, a tail curve).\n"
            "- circle: it is meant to be a circle (a head, an eye, a wheel).\n"
            "- ellipse: it is meant to be an oval (a body, an egg).\n"
            "- close: a shape left open by a small gap that should be closed.\n"
            "- delete: a stray speck, scribble, or duplicate stroke laid over another.\n"
            "- transform: move, scale, or turn a group of strokes together about their center: scale (1 = same, "
            "0.5 to 2), rotate (degrees, -60 to 60, clockwise), dx and dy (pixels). Use it for 'bigger ears', 'tilt "
            "the head', 'move the eyes closer'. For every other op set scale 1, rotate 0, dx 0, dy 0.\n"
            "Only edit what the request needs; leave everything else out (unlisted strokes stay exactly as drawn). "
            "Never use circle or ellipse on a stroke that is not round in the picture. `add`: new strokes ONLY if the "
            "request asks for something new (\"add clouds\"); otherwise empty. Each added stroke: color #rrggbb, "
            "width in pixels, fill (#rrggbb or empty), points in pixels (0-1000 x 0-650), at most "
            f"{MAX_VARIATION_POINTS} points, in the artist's style. note: at most 12 words saying what changed.",
        ], _RefinePlan)
        allowed = set(live)
        edits = []
        for edit in result.edits[:MAX_REFINE_EDITS]:
            op = (edit.op or "").strip().lower()
            picked = [i for i in dict.fromkeys(edit.strokes) if i in allowed]
            if op not in REFINE_OPS or not picked:
                continue
            num = lambda v, lo, hi, d: min(hi, max(lo, v)) if isinstance(v, (int, float)) and math.isfinite(v) else d  # noqa: E731
            item = {"op": op, "strokes": picked, "scale": 1.0, "rotate": 0.0, "dx": 0.0, "dy": 0.0}
            if op == "transform":
                item.update(scale=round(num(edit.scale, 0.5, 2.0, 1.0), 3), rotate=round(num(edit.rotate, -60, 60, 0.0), 2),
                            dx=round(num(edit.dx, -300, 300, 0.0), 1), dy=round(num(edit.dy, -300, 300, 0.0), 1))
                if abs(item["scale"] - 1) < 0.01 and abs(item["rotate"]) < 0.5 and abs(item["dx"]) < 1 and abs(item["dy"]) < 1:
                    continue
            edits.append(item)
        doomed = {i for edit in edits if edit["op"] == "delete" for i in edit["strokes"]}
        if doomed and len(doomed) >= max(1, len(live) * 0.6):  # a cleanup never deletes the drawing
            edits = [edit for edit in edits if edit["op"] != "delete"]
        out, _, added = apply_variation(strokes, _Variation(note="", keep=list(range(len(strokes))), strokes=result.add[:MAX_REFINE_ADDS]))
        add = out[len(strokes):]
        if not edits and not add:
            raise AIError("Nothing to change there. Say how: \u201csmoother lines\u201d, \u201ca rounder head\u201d, \u201cbigger ears\u201d.")
        return {"kind": "refine", "note": result.note.strip()[:120], "prompt": request.prompt, "target": request.target,
                "edits": edits, "add": add, "source_strokes": len(live)}

    def plan_variations(self, asset: dict, request: VariationPlanRequest) -> list[dict]:
        """A short, editable plan: one brief per variation. The artist edits it before anything is drawn."""
        layers = [Layer.model_validate(layer) for layer in asset["layers"]]
        result = self._json([
            types.Part.from_bytes(data=png_bytes(render_image(layers)), mime_type="image/png"),
            f"This is {asset['name']!r}, a {asset['type']} an animator drew"
            + (f" ({asset['description']})" if asset.get("description") else "") + ". "
            f"They need {request.count} variations of it for: {request.goal}\n"
            f"Plan exactly {request.count} distinct variations. Each must stay recognizably the same family, "
            f"style, palette, and size, and change only 1-3 concrete, drawable things (pose, held item, "
            f"expression, accessory, build, markings, damage...), so it can be made by editing the original "
            f"line art. Make them clearly different from each other. For each, return a name (2-3 words, "
            f"Title Case, no quotes) and a brief (one sentence, at most 16 words, saying exactly what changes).",
        ], _Plan)
        plan = []
        for item in result.items[:request.count]:
            name, brief = " ".join(item.name.split())[:40], " ".join(item.brief.split())[:200]
            if name and len(brief) >= 3:
                plan.append({"name": name, "brief": brief})
        if not plan:
            raise AIError("Gemini couldn't plan variations. Try describing what they're for.")
        return plan

    def variation(self, asset: dict, request: VariationRequest) -> dict:
        """A derivative of the artist's own strokes: keep what the brief doesn't touch, add only what it needs."""
        layers = [Layer.model_validate(layer) for layer in asset["layers"]]
        strokes = source_strokes(layers)
        result = self._json([
            "Image: the artist's original drawing on a 1000x650 canvas.",
            types.Part.from_bytes(data=png_bytes(render_image(layers)), mime_type="image/png"),
            f"Its strokes, in drawing order (pixel coordinates; (0,0) is top-left):\n{encode_strokes(strokes)}\n\n"
            f"You help an animator make a variation of {asset['name']!r} by EDITING their line art, never by "
            f"redrawing it from scratch. Variation: {request.brief}\n"
            f"Return `keep`: the numbers of every original stroke to keep exactly as is (keep as many as "
            f"possible). Return `strokes`: only the new or changed strokes the variation needs (a changed "
            f"stroke is left out of keep and redrawn here). Match the artist's colors, widths, and style; "
            f"keep the same overall size and position on the canvas. Each stroke: color #rrggbb, width in "
            f"pixels, fill (#rrggbb for a closed filled shape, or empty), and points as a polyline in pen "
            f"order, pixel coordinates within 0-1000 x 0-650, at most {MAX_VARIATION_POINTS} points. "
            f"Also return a note (at most 12 words) saying what you changed.",
        ], _Variation)
        out, kept, added = apply_variation(strokes, result)
        if not added and kept == sum(1 for stroke in strokes if not stroke.erase):
            raise AIError("Gemini returned the drawing unchanged. Try a more specific brief.")
        if not any(not stroke.get("erase") for stroke in out):
            raise AIError("Gemini's variation came back empty. Try again or reword the brief.")
        return {"brief": request.brief, "note": result.note.strip()[:120], "strokes": out, "kept": kept,
                "added": added, "source_strokes": sum(1 for stroke in strokes if not stroke.erase),
                "source": {"asset_id": asset["id"], "version": asset["version"], "name": asset["name"]}}
