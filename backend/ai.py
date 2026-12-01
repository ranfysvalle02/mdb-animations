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
from pydantic import BaseModel, Field

from backend import ingest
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
    color: str = ""
    width: float = 0.0
    fill: str = ""
    points: list[_Point]
    closed: bool = False
    taper: bool = False


class _Variation(BaseModel):
    note: str
    keep: list[int]
    strokes: list[_VarStroke]


class _Edit(BaseModel):
    op: str
    strokes: list[int]
    scale: float = 1.0
    rotate: float = 0.0
    dx: float = 0.0
    dy: float = 0.0
    sx: float = 1.0
    sy: float = 1.0
    color: str = ""
    fill: str = ""
    width: float = 0.0
    start: float = 0.0
    end: float = 1.0


class _Feature(BaseModel):
    name: str
    strokes: list[int] = Field(default_factory=list)


class _RefineStep(BaseModel):
    label: str
    replaces: list[int] = Field(default_factory=list)
    edits: list[_Edit] = Field(default_factory=list)
    add: list[_VarStroke] = Field(default_factory=list)


class _RefinePlan(BaseModel):
    # Field order is generation order: read the request and inventory the drawing before planning any edits.
    intent: str = ""
    features: list[_Feature] = Field(default_factory=list)
    note: str
    steps: list[_RefineStep] = Field(default_factory=list)
    edits: list[_Edit] = Field(default_factory=list)
    add: list[_VarStroke] = Field(default_factory=list)


# Refine is a plan of edits the studio's code applies exactly (js/ai-flows.js applyEdits) plus optional style-matched
# feature strokes, grouped into toggleable steps the artist can preview and customize before applying.
REFINE_OPS = ("smooth", "taper", "line", "curve", "circle", "ellipse", "close", "delete", "transform", "restyle", "trim")
MAX_REFINE_EDITS = 60
MAX_REFINE_ADDS = 48
# A kept stroke with this share of its length lying under a step's new strokes is a ghost of the part they replace.
GHOST_SHARE = 0.6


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


def annotated_refine_map(picture: "PILImage.Image", strokes: list[Stroke], indices: list[int]) -> "PILImage.Image":
    """Zoomed crop of the target strokes with true 1000x650 pixel gridlines and non-overlapping leader-line S-badges."""
    all_pts = [(p.x * CANVAS_WIDTH, p.y * CANVAS_HEIGHT) for i in indices for p in strokes[i].points]
    if not all_pts:
        return picture.copy()
    xs, ys = [x for x, _ in all_pts], [y for _, y in all_pts]
    pad = 120
    x0 = max(0, int(min(xs)) - pad)
    y0 = max(0, int(min(ys)) - pad)
    x1 = min(CANVAS_WIDTH, int(max(xs)) + pad)
    y1 = min(CANVAS_HEIGHT, int(max(ys)) + pad)
    if x1 - x0 < 320:
        cx = (x0 + x1) // 2
        x0, x1 = max(0, cx - 160), min(CANVAS_WIDTH, cx + 160)
    if y1 - y0 < 240:
        cy = (y0 + y1) // 2
        y0, y1 = max(0, cy - 120), min(CANVAS_HEIGHT, cy + 120)

    crop = picture.crop((x0, y0, x1, y1))
    scale = min(2.0, max(1.0, 820.0 / max(1, x1 - x0)))
    zw, zh = max(1, round((x1 - x0) * scale)), max(1, round((y1 - y0) * scale))
    sheet = crop.resize((zw, zh), PILImage.LANCZOS) if scale > 1.02 else crop.copy()
    pen = ImageDraw.Draw(sheet)

    # Coordinate grid in true 1000x650 canvas pixels so the model reads exact attachment coordinates.
    gx_start = (x0 // 50) * 50
    for gx in range(gx_start, x1 + 1, 50):
        if gx < x0:
            continue
        sx = round((gx - x0) * scale)
        major = gx % 100 == 0
        pen.line([(sx, 0), (sx, zh)], fill="#93c5fd" if major else "#e2e8f0", width=1)
        if major and 18 <= sx <= zw - 28:
            pen.rectangle((sx + 2, 2, sx + 2 + 6 * len(str(gx)) + 4, 14), fill="#eff6ff")
            pen.text((sx + 4, 3), str(gx), fill="#1d4ed8")

    gy_start = (y0 // 50) * 50
    for gy in range(gy_start, y1 + 1, 50):
        if gy < y0:
            continue
        sy = round((gy - y0) * scale)
        major = gy % 100 == 0
        pen.line([(0, sy), (zw, sy)], fill="#93c5fd" if major else "#e2e8f0", width=1)
        if major and 18 <= sy <= zh - 16:
            pen.rectangle((2, sy + 2, 2 + 6 * len(str(gy)) + 4, sy + 14), fill="#eff6ff")
            pen.text((4, sy + 3), str(gy), fill="#1d4ed8")

    # Place stroke ID badges slightly offset from small details with leader lines so eyes/noses stay visible.
    placed: list[tuple[float, float]] = []
    offsets = [(14, -14), (-22, -14), (14, 12), (-22, 12), (0, -20), (0, 18), (24, 0), (-30, 0)]
    for idx_pos, i in enumerate(indices):
        pts = strokes[i].points
        anchor = pts[len(pts) // 2]
        ax = (anchor.x * CANVAS_WIDTH - x0) * scale
        ay = (anchor.y * CANVAS_HEIGHT - y0) * scale
        label = f"S{i}"
        bw = 6 * len(label) + 6
        best_xy = (ax + 12, ay - 12)
        best_score = -1e9
        for k in range(len(offsets)):
            ox, oy = offsets[(idx_pos + k) % len(offsets)]
            bx = min(zw - bw - 2, max(2, ax + ox))
            by = min(zh - 15, max(16, ay + oy))
            crowd = min((math.hypot(bx - px, by - py) for px, py in placed), default=999.0)
            if crowd > best_score:
                best_score = crowd
                best_xy = (bx, by)
        bx, by = best_xy
        placed.append((bx, by))
        pen.line([(ax, ay), (bx + bw / 2, by + 6)], fill="#7c3aed", width=1)
        pen.rectangle((bx, by, bx + bw, by + 13), fill="#5b21b6", outline="#ffffff")
        pen.text((bx + 3, by + 1), label, fill="#ffffff")
    return sheet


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


def smooth_refine_points(pixels: list[tuple[float, float]], *, closed: bool = False, taper: bool = False) -> list[dict]:
    """Corner-aware Catmull-Rom smoothing for Refine additions: sharp corners (>60 deg, like cat ear tips or noses)
    stay crisp while curved arcs (whiskers, tails, smiles) interpolate smoothly, with optional pen-tip taper."""
    pts: list[tuple[float, float]] = []
    for x, y in pixels:
        cx, cy = min(float(CANVAS_WIDTH), max(0.0, x)), min(float(CANVAS_HEIGHT), max(0.0, y))
        if not pts or math.hypot(cx - pts[-1][0], cy - pts[-1][1]) > 0.5:
            pts.append((cx, cy))
    if not pts:
        return []
    if len(pts) == 1:
        x, y = pts[0]
        return [{"x": round(x / CANVAS_WIDTH, 4), "y": round(y / CANVAS_HEIGHT, 4), "pressure": 0.75}]
    if closed and len(pts) >= 3 and math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) > 1.5:
        pts = [*pts, pts[0]]

    if len(pts) == 2:
        if taper:
            steps = max(4, min(24, math.ceil(math.dist(pts[0], pts[1]) / 6.0)))
            sampled = [(pts[0][0] + (pts[1][0] - pts[0][0]) * k / steps,
                        pts[0][1] + (pts[1][1] - pts[0][1]) * k / steps) for k in range(steps + 1)]
        else:
            sampled = pts
    else:
        corners = [0]
        for i in range(1, len(pts) - 1):
            ux, uy = pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]
            vx, vy = pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]
            lu, lv = math.hypot(ux, uy), math.hypot(vx, vy)
            if lu > 1.5 and lv > 1.5 and (ux * vx + uy * vy) / (lu * lv) < 0.5:
                corners.append(i)
        corners.append(len(pts) - 1)
        sampled = []
        for a, b in zip(corners, corners[1:]):
            seg = pts[a:b + 1]
            part = smooth(seg) if len(seg) >= 3 else seg
            if sampled:
                part = part[1:]
            sampled.extend((min(float(CANVAS_WIDTH), max(0.0, x)), min(float(CANVAS_HEIGHT), max(0.0, y))) for x, y in part)
        if len(sampled) > MAX_STROKE_POINTS:
            stride = math.ceil(len(sampled) / MAX_STROKE_POINTS)
            sampled = sampled[::stride] + [sampled[-1]]

    n = len(sampled)
    out = []
    for idx, (x, y) in enumerate(sampled):
        if taper and n >= 3 and not closed:
            t = idx / (n - 1)
            u = min(1.0, min(t / 0.22, (1.0 - t) / 0.28))
            pr = round(0.22 + 0.63 * (u * u * (3.0 - 2.0 * u)), 3)
        else:
            pr = 0.75
        out.append({"x": min(1.0, max(0.0, x / CANVAS_WIDTH)), "y": min(1.0, max(0.0, y / CANVAS_HEIGHT)), "pressure": pr})
    return out


def compile_refine_adds(existing: list[Stroke], raw_strokes: list[_VarStroke],
                        fallback: tuple[str, int]) -> list[dict]:
    """Validate and smooth new strokes generated during Refine in the artist's own ink palette and weight."""
    budget_strokes = min(MAX_REFINE_ADDS, MAX_STROKES - len(existing))
    budget_points = MAX_POINTS - sum(len(s.points) for s in existing)
    seq = max((s.seq or 0 for s in existing), default=0)
    added: list[dict] = []
    for item in raw_strokes[:max(0, budget_strokes)]:
        pixels = [(p.x, p.y) for p in item.points[:MAX_VARIATION_POINTS] if math.isfinite(p.x) and math.isfinite(p.y)]
        points = smooth_refine_points(pixels, closed=bool(item.closed or HEX.match(item.fill or "")), taper=bool(item.taper))
        if not points or len(points) > budget_points:
            continue
        width = item.width if isinstance(item.width, (int, float)) and math.isfinite(item.width) and item.width > 0 else fallback[1]
        color = (item.color if HEX.match(item.color or "") else fallback[0]).lower()
        fill = item.fill.lower() if HEX.match(item.fill or "") else None
        added.append(Stroke(
            color=color, width=min(40, max(1, width)), points=points, fill=fill, ai=True, seq=seq + len(added) + 1,
        ).model_dump())
        budget_points -= len(points)
    return added


def clean_refine_edits(raw_edits: list[_Edit], allowed: set[int]) -> list[dict]:
    """Normalize and clamp Refine edit operations while keeping exact schema compatibility."""
    num = lambda v, lo, hi, d: min(hi, max(lo, v)) if isinstance(v, (int, float)) and math.isfinite(v) else d  # noqa: E731
    edits: list[dict] = []
    for edit in raw_edits[:MAX_REFINE_EDITS]:
        op = (edit.op or "").strip().lower()
        picked = [i for i in dict.fromkeys(edit.strokes) if i in allowed]
        if op not in REFINE_OPS or not picked:
            continue
        item: dict = {"op": op, "strokes": picked, "scale": 1.0, "rotate": 0.0, "dx": 0.0, "dy": 0.0}
        if op == "transform":
            scale = round(num(edit.scale, 0.5, 2.0, 1.0), 3)
            sx = round(num(edit.sx, 0.4, 2.5, 1.0), 3)
            sy = round(num(edit.sy, 0.4, 2.5, 1.0), 3)
            rot = round(num(edit.rotate, -60, 60, 0.0), 2)
            dx = round(num(edit.dx, -350, 350, 0.0), 1)
            dy = round(num(edit.dy, -350, 350, 0.0), 1)
            item.update(scale=scale, rotate=rot, dx=dx, dy=dy)
            if abs(sx - 1.0) >= 0.01:
                item["sx"] = sx
            if abs(sy - 1.0) >= 0.01:
                item["sy"] = sy
            if (abs(scale - 1.0) < 0.01 and abs(sx - 1.0) < 0.01 and abs(sy - 1.0) < 0.01
                    and abs(rot) < 0.5 and abs(dx) < 1.0 and abs(dy) < 1.0):
                continue
        elif op == "restyle":
            changed = False
            if HEX.match(edit.color or ""):
                item["color"] = edit.color.lower()
                changed = True
            fill_raw = (edit.fill or "").strip().lower()
            if HEX.match(fill_raw) or fill_raw == "none":
                item["fill"] = fill_raw
                changed = True
            if isinstance(edit.width, (int, float)) and math.isfinite(edit.width) and edit.width >= 1.0:
                item["width"] = round(min(40.0, max(1.0, edit.width)), 1)
                changed = True
            if not changed:
                continue
        elif op == "trim":
            start, end = sorted((num(edit.start, 0.0, 1.0, 0.0), num(edit.end, 0.0, 1.0, 1.0)))
            if end - start < 0.03:
                continue
            if end - start > 0.97:
                item["op"] = "delete"
            else:
                item.update(start=round(start, 3), end=round(end, 3))
        elif op == "close" and HEX.match(edit.fill or ""):
            item["fill"] = edit.fill.lower()
        edits.append(item)
    return edits


def _polyline_px(points) -> list[tuple[float, float]]:
    return [(p["x"] * CANVAS_WIDTH, p["y"] * CANVAS_HEIGHT) if isinstance(p, dict)
            else (p.x * CANVAS_WIDTH, p.y * CANVAS_HEIGHT) for p in points]


def _resample_px(pts: list[tuple[float, float]], step: float) -> list[tuple[float, float]]:
    """Evenly spaced samples along a polyline, so a share of samples is a share of its length."""
    if len(pts) < 2:
        return list(pts)
    out, carry = [pts[0]], 0.0
    for a, b in zip(pts, pts[1:]):
        d = math.dist(a, b)
        t = step - carry
        while t <= d:
            out.append((a[0] + (b[0] - a[0]) * t / d, a[1] + (b[1] - a[1]) * t / d))
            t += step
        carry = d - (t - step)
    if out[-1] != pts[-1]:
        out.append(pts[-1])
    return out


def _dist_to_segment(p: tuple[float, float], a: tuple[float, float], b: tuple[float, float]) -> float:
    vx, vy = b[0] - a[0], b[1] - a[1]
    span = vx * vx + vy * vy
    t = 0.0 if span == 0 else max(0.0, min(1.0, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / span))
    return math.hypot(p[0] - a[0] - t * vx, p[1] - a[1] - t * vy)


def ghost_strokes(strokes: list[Stroke], candidates: list[int], added: list[dict], radius: float) -> list[int]:
    """Old strokes that the newly added strokes redraw on top of: most of their length lies within ``radius`` px of
    the new ink. Keeping them is what leaves 'double ears' — a second, older copy of the replaced part."""
    segments = []
    for stroke in added:
        pts = _polyline_px(stroke["points"])
        segments += list(zip(pts, pts[1:])) if len(pts) > 1 else [(pts[0], pts[0])]
    if not segments:
        return []
    ghosts = []
    for i in candidates:
        samples = _resample_px(_polyline_px(strokes[i].points), 4.0)
        if len(samples) < 3:
            continue
        xs, ys = [x for x, _ in samples], [y for _, y in samples]
        x0, x1, y0, y1 = min(xs) - radius, max(xs) + radius, min(ys) - radius, max(ys) + radius
        local = [(a, b) for a, b in segments
                 if max(a[0], b[0]) >= x0 and min(a[0], b[0]) <= x1 and max(a[1], b[1]) >= y0 and min(a[1], b[1]) <= y1]
        if not local:
            continue
        near = sum(1 for p in samples if any(_dist_to_segment(p, a, b) <= radius for a, b in local))
        if near / len(samples) >= GHOST_SHARE:
            ghosts.append(i)
    return ghosts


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

    def _json(self, contents: list, schema: type[BaseModel], *, thinking: str = "low") -> BaseModel:
        response = self._generate(
            model=self.text_model, contents=contents,
            config=types.GenerateContentConfig(
                response_mime_type="application/json", response_schema=schema,
                thinking_config=types.ThinkingConfig(thinking_level=thinking),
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

    def refine_sculpt(self, request: RefineRequest) -> dict:
        """Visual Sculpt refinement: Gemini's image model redraws/transforms the target layer in the artist's own palette
        and position on pure white paper, returning a crisp preview + transparent cutout before anything is applied."""
        target = request.layers[request.target]
        isolated = target.model_copy(update={"visible": True, "opacity": 1.0})
        target_sheet = render_sheet([isolated])
        framed = PILImage.new("RGB", (CANVAS_WIDTH, CANVAS_HEIGHT + 2 * MOMENT_PAD), "white")
        framed.paste(on_paper(target_sheet), (0, MOMENT_PAD))
        inks = palette([isolated], (0, 0, CANVAS_WIDTH, CANVAS_HEIGHT)) or [("#123b38", 6)]
        palette_desc = ", ".join(f"{col} (~{w}px)" for col, w in inks[:3])
        about = f' ({request.title!r})' if request.title else ""
        other_visible = [idx for idx, lyr in enumerate(request.layers) if lyr.visible and idx != request.target and lyr.inked]
        parts: list = []
        if other_visible:
            parts += [
                "Image 1 (context only — do NOT include other layers in your output): the full canvas.",
                types.Part.from_bytes(data=png_bytes(render_image(request.layers)), mime_type="image/png"),
                "Image 2 (the layer to refine): refine ONLY this subject in place.",
            ]
        parts += [
            types.Part.from_bytes(data=png_bytes(framed), mime_type="image/png"),
            f"You are an expert 2D animator and character designer refining an artist's hand-drawn layer{about}.\n"
            f"Artist's refinement direction: {request.prompt}\n"
            f"Keep the subject in the SAME position and overall scale on the canvas, matching the artist's 2D hand-drawn "
            f"line style, ink palette ({palette_desc}), and line weight, while boldly and clearly fulfilling '{request.prompt}' "
            "with expressive, confident 2D shapes, clean silhouettes, and charming details. "
            "Draw ONLY the refined subject on a pure, solid #FFFFFF white background — zero background scenery, "
            "zero text, zero borders, zero watermarks.",
        ]
        sculpted = self._picture(parts, aspect="3:2")
        cropped = sculpted.resize(framed.size, PILImage.LANCZOS).crop((0, MOMENT_PAD, CANVAS_WIDTH, CANVAS_HEIGHT + MOMENT_PAD))
        cutout = ingest.paper_to_rgba(cropped)
        if cutout.getchannel("A").getbbox() is None:
            raise AIError("Gemini's visual refinement came back blank. Try rewording your prompt.")

        # Composite preview with all other visible layers in place so the studio shows exact canvas context.
        preview_canvas = PILImage.new("RGBA", (CANVAS_WIDTH, CANVAS_HEIGHT), (255, 255, 255, 255))
        for idx, lyr in enumerate(request.layers):
            if not lyr.visible:
                continue
            if idx == request.target:
                layer_img = cutout
                if lyr.opacity < 1.0:
                    layer_img = cutout.copy()
                    layer_img.putalpha(layer_img.getchannel("A").point(lambda a, op=lyr.opacity: round(a * op)))
                preview_canvas.alpha_composite(layer_img)
            else:
                preview_canvas.alpha_composite(render_sheet([lyr]))

        live = [i for i, s in enumerate(target.strokes) if not s.erase]
        return {
            "kind": "refine",
            "mode": "sculpt",
            "note": f"Visual sculpt: {request.prompt}"[:120],
            "prompt": request.prompt,
            "target": request.target,
            "image": data_url(cutout),
            "preview": data_url(preview_canvas.convert("RGB")),
            "ink": {"color": inks[0][0], "width": inks[0][1]},
            "steps": [{"label": "Visual sculpt", "edits": [], "add": []}],
            "edits": [],
            "add": [],
            "source_strokes": len(live),
        }

    def refine(self, request: RefineRequest) -> dict:
        """Refine one layer as a previewable plan of semantic steps (exact geometry ops on existing strokes plus
        style-matched added strokes when features change), or delegate to Visual Sculpt when mode='sculpt'."""
        if request.mode == "sculpt":
            return self.refine_sculpt(request)

        target_layer = request.layers[request.target]
        strokes = target_layer.strokes
        live = [i for i, stroke in enumerate(strokes) if not stroke.erase]
        clean_canvas = render_image(request.layers)
        zoom_map = annotated_refine_map(clean_canvas, strokes, live)
        inks = palette([target_layer.model_copy(update={"visible": True})], (0, 0, CANVAS_WIDTH, CANVAS_HEIGHT)) or [("#123b38", 6)]
        dom_color, dom_width = inks[0]

        rows = []
        all_xs, all_ys = [], []
        for i in live:
            pts = [(p.x * CANVAS_WIDTH, p.y * CANVAS_HEIGHT) for p in strokes[i].points]
            xs, ys = [x for x, _ in pts], [y for _, y in pts]
            all_xs.extend(xs)
            all_ys.extend(ys)
            length = sum(math.dist(pts[k - 1], pts[k]) for k in range(1, len(pts)))
            gap = math.dist(pts[0], pts[-1])
            closed = len(pts) > 3 and gap < max(6.0, 0.12 * length)
            cx, cy = round((min(xs) + max(xs)) / 2), round((min(ys) + max(ys)) / 2)
            even = _resample_px(pts, max(1.0, length / 64))
            marks = " ".join(f"{pct}%({round(x)},{round(y)})" for pct in (0, 25, 50, 75, 100)
                             for x, y in [even[min(len(even) - 1, round(pct / 100 * (len(even) - 1)))]])
            rows.append(
                f"S{i}: color {strokes[i].color.lower()} width {round(strokes[i].width, 1)}"
                f"{f' fill {strokes[i].fill.lower()}' if strokes[i].fill else ''}, {len(pts)} pts, "
                f"{'closed' if closed else 'open'}, box {round(min(xs))},{round(min(ys))}..{round(max(xs))},{round(max(ys))} "
                f"center ({cx},{cy}), len {round(length)}px, along its length {marks}"
            )
        subject_box = (
            f"Subject bounds: x={round(min(all_xs))}..{round(max(all_xs))}, y={round(min(all_ys))}..{round(max(all_ys))}, "
            f"center=({round((min(all_xs) + max(all_xs)) / 2)},{round((min(all_ys) + max(all_ys)) / 2)}), "
            f"primary ink={dom_color} width={dom_width}px."
        )

        result = self._json([
            "Image 1: the artist's clean 1000x650 canvas (unmarked so you can see every small eye, mouth, ear, and line).",
            types.Part.from_bytes(data=png_bytes(clean_canvas), mime_type="image/png"),
            "Image 2: zoomed view of the target layer with 1000x650 pixel coordinate gridlines and S-number leader tags.",
            types.Part.from_bytes(data=png_bytes(zoom_map), mime_type="image/png"),
            f"{subject_box}\nStrokes of the target layer:\n" + "\n".join(rows)
            + "\n\nExact stroke polylines (1000x650 canvas pixels):\n" + encode_strokes(strokes) + "\n\n"
            f"Artist's refinement request{f' for {request.title!r}' if request.title else ''}: {request.prompt}\n\n"
            "You are a master 2D clean-up animator and character designer. Work in this order:\n"
            "A. `intent`: the artist may be a young kid using vague words ('make it cooler', 'more cat', 'fix it', "
            "'make it cute'). Read the request generously in light of what is drawn and restate it as one friendly, "
            "concrete sentence (under 22 words) naming the exact parts you will change, e.g. 'Swap the round ears for "
            "pointy cat ears, add whiskers and a little cat nose.' Be decisive; never ask questions.\n"
            "B. `features`: inventory the drawing BEFORE planning. List every recognizable part (head, left ear, right "
            "ear, eyes, nose, mouth, whiskers, body, tail, ...) with ALL the S-numbers that draw it. One stroke may "
            "belong to two parts (one continuous line drawing both head and ears) — list it under both.\n"
            "C. `steps`: 1-6 logical, independently toggleable steps (short human `label` like 'Pointed cat ears', "
            "'Cheek whiskers', 'Cat nose & mouth', 'Rounder head', 'Smooth outlines'), each with `replaces`, `edits` and "
            "`add`.\n"
            "THE GOLDEN RULE — ONE VERSION OF EVERY PART: if a part already exists in `features`, either reshape it "
            "with `edits`, or redraw it with `add` AND put ALL of its old S-numbers in that same step's `replaces` "
            "(they are erased when the step is on). Never smooth/curve/keep an old part while also adding a new copy of "
            "it — that leaves doubled ears, eyes, or outlines. If the old part shares one stroke with something you "
            "keep (ear bumps drawn in the same line as the head), do NOT replace that whole stroke: `trim` just the "
            "old part's portion of it instead.\n"
            "Available `edits` ops on existing S-numbered strokes:\n"
            "- smooth: steady jittery hand lines while keeping intentional corners.\n"
            "- taper: add crisp animator pen-tip taper to open strokes.\n"
            "- line: make a stroke one clean straight segment.\n"
            "- curve: make an open stroke one smooth arc (brow, smile, cheek, tail).\n"
            "- circle: fit a clean circle ONLY if the stroke is meant to be circular (head, eye, wheel).\n"
            "- ellipse: fit an oval ONLY if the stroke is meant to be oval.\n"
            "- close: close a small gap in a nearly closed shape (optional `fill` #rrggbb).\n"
            "- transform: scale/squash/stretch/rotate/move strokes around their shared center: `scale` (0.5..2.0), "
            "optional non-uniform `sx` and `sy` (0.4..2.5), `rotate` (-60..60 deg clockwise), `dx` and `dy` (pixels).\n"
            "- restyle: update `color` (#rrggbb), `fill` (#rrggbb or 'none'), and/or `width` (1..40) while keeping the path.\n"
            "- trim: erase only the portion of ONE stroke between `start` and `end` (fractions 0..1 of its length, "
            "measured from its first point; read them off the 0%/25%/50%/75%/100% marks listed for each stroke), keeping "
            "the rest — e.g. cut a round ear bump out of a head outline before adding a pointed ear there.\n"
            "- delete: remove stray scribbles (prefer `replaces` for parts you redraw).\n\n"
            "CRITICAL GUIDELINES FOR CREATIVE / CHARACTER / STYLE PROMPTS (e.g. 'make it more catlike', 'fiercer', "
            "'add wings', 'chibi proportions'):\n"
            "1. Do NOT timidly smooth lines when the artist asks for a visual transformation! Decompose what iconic "
            "2D traits make the drawing unmistakably match the request (e.g. for 'catlike': sharp triangular outer & "
            "inner ears anchored directly on the upper head arc, small triangle nose + twin-curved 'w' mouth centered "
            "below the eyes, 3 symmetrical tapered whiskers on each cheek, vertical slit pupils or almond eyes, sleek "
            "curved tail or cheek fur tufts if space allows).\n"
            "2. Replace conflicting parts cleanly: list superseded strokes in the SAME step's `replaces` (or `trim` the "
            "shared portion) as their replacement `add` strokes, so old and new parts never awkwardly overlap.\n"
            "3. Anchor coordinates accurately: read the exact (x,y) pixel coordinates off Image 2's grid and the S-stroke "
            "polylines so ears, hats, limbs, whiskers, and facial features attach right onto the subject's contours and "
            "left/right pairs stay balanced across the subject's centerline.\n"
            f"4. Match the artist's ink style (primary color {dom_color}, contour width ~{dom_width}px, finer details "
            f"~{max(2, round(dom_width * 0.6))}px). For `add` strokes: sharp corners (>60 deg turn, like triangle ear "
            "tips) stay crisp automatically; gentle multi-point curves (4-12 pts) smooth into silky splines automatically. "
            "Set `closed: true` on closed shapes and `taper: true` on whiskers, fur tufts, lashes, or dynamic lines.\n"
            "5. Every stroke in `add` MUST contain `points` (2-12 `{x, y}` coordinates in 1000x650 canvas pixels). "
            "Never `delete`/`replaces` an existing feature unless you include replacement `add` strokes with `points`, or "
            "the artist explicitly asked to remove it. Leave top-level `edits` and `add` empty when using `steps`. "
            "Write `note` (under 14 words) summarizing what your refinement changes.",
        ], _RefinePlan, thinking="medium")

        allowed = set(live)
        raw_steps: list[tuple[str, list[int], list[_Edit], list[_VarStroke]]] = []
        for idx, step in enumerate(result.steps[:10]):
            label = " ".join((step.label or "").split())[:48] or f"Step {idx + 1}"
            raw_steps.append((label, step.replaces, step.edits, step.add))
        if result.edits or result.add:
            raw_steps.append(("Refined strokes" if raw_steps else (result.note.strip()[:48] or "Refinement"), [], result.edits, result.add))

        compiled_steps: list[dict] = []
        running_strokes = list(strokes)
        for label, replaces, step_edits_raw, step_add_raw in raw_steps:
            c_edits = clean_refine_edits(step_edits_raw, allowed)
            c_add = compile_refine_adds(running_strokes, step_add_raw, (dom_color, dom_width))
            # A replacement erases the old part only alongside the new one, so toggling the step off restores it.
            deleted = {i for e in c_edits if e["op"] == "delete" for i in e["strokes"]}
            swapped = [i for i in dict.fromkeys(replaces) if i in allowed and i not in deleted] if c_add else []
            if swapped:
                c_edits.append({"op": "delete", "strokes": swapped, "scale": 1.0, "rotate": 0.0, "dx": 0.0, "dy": 0.0})
            if c_edits or c_add:
                running_strokes.extend(Stroke.model_validate(s) for s in c_add)
                compiled_steps.append({"label": label, "edits": c_edits, "add": c_add})

        flat_edits = [e for s in compiled_steps for e in s["edits"]][:MAX_REFINE_EDITS]
        flat_add = [a for s in compiled_steps for a in s["add"]][:MAX_REFINE_ADDS]

        # Protect the drawing from losing features without replacements unless the prompt explicitly asked to remove them.
        wants_removal = any(w in request.prompt.lower() for w in ("remove", "delete", "erase", "without", "clean stray"))
        doomed = {i for edit in flat_edits if edit["op"] == "delete" for i in edit["strokes"]}
        strip_deletes = bool(doomed) and (
            (not flat_add and (not wants_removal or len(doomed) >= max(1, len(live) * 0.6)))
            or (len(doomed) >= len(live) and not flat_add)
        )
        if strip_deletes:
            for step in compiled_steps:
                step["edits"] = [e for e in step["edits"] if e["op"] != "delete"]
            compiled_steps = [s for s in compiled_steps if s["edits"] or s["add"]]
            flat_edits = [e for s in compiled_steps for e in s["edits"]][:MAX_REFINE_EDITS]

        # Ghost-line guard: an old stroke left lying under a step's new strokes is the 'double ears' failure (the
        # model smoothed or kept the part it redrew). Erase it with that step, flagged `auto` so the artist can keep it.
        radius = min(40.0, max(18.0, dom_width * 3.5))
        claimed = {i for e in flat_edits if e["op"] in ("delete", "trim", "transform") for i in e["strokes"]}
        for step in compiled_steps:
            if not step["add"]:
                continue
            ghosts = ghost_strokes(strokes, [i for i in live if i not in claimed], step["add"], radius)
            if ghosts:
                step["edits"].append({"op": "delete", "strokes": ghosts, "scale": 1.0, "rotate": 0.0,
                                      "dx": 0.0, "dy": 0.0, "auto": True})
                claimed.update(ghosts)
        flat_edits = [e for s in compiled_steps for e in s["edits"]][:MAX_REFINE_EDITS]

        if not flat_edits and not flat_add:
            raise AIError("Nothing to change there. Say how: \u201csmoother lines\u201d, \u201ca rounder head\u201d, \u201cmake it more catlike\u201d.")

        # Ensure every step carries a crisp, descriptive label when synthesized from raw edits/adds.
        if len(compiled_steps) == 1 and compiled_steps[0]["label"] == (result.note.strip()[:48] or "Refinement") and len(flat_edits) + (1 if flat_add else 0) > 1:
            op_names = {
                "smooth": "Smooth rough lines", "taper": "Taper stroke tips", "line": "Straighten lines",
                "curve": "Smooth curves", "circle": "Round into circle", "ellipse": "Shape into oval",
                "close": "Close open gaps", "delete": "Remove replaced strokes", "transform": "Adjust proportions",
                "restyle": "Update ink & fill", "trim": "Trim replaced line parts",
            }
            split_steps: list[dict] = []
            for e in flat_edits:
                split_steps.append({"label": op_names.get(e["op"], e["op"].title()), "edits": [e], "add": []})
            if flat_add:
                split_steps.append({"label": f"Add {len(flat_add)} new stroke{'s' if len(flat_add) != 1 else ''}", "edits": [], "add": flat_add})
            compiled_steps = split_steps

        return {
            "kind": "refine",
            "mode": "strokes",
            "note": result.note.strip()[:140],
            "intent": " ".join(result.intent.split())[:180],
            "prompt": request.prompt,
            "target": request.target,
            "steps": compiled_steps,
            "edits": flat_edits,
            "add": flat_add,
            "source_strokes": len(live),
        }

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
