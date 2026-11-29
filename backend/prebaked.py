"""Pre-baked starter assets that ship with Inkling so every user can browse, remix, and import right away."""

import math
from functools import lru_cache

from backend.art import art_stats
from backend.demo import city, circle, fox_versions, hills, house, pine, rocket, stroke
from backend.library import png_bytes, render_image
from backend.models import Layer

W, H = 1000, 650


def _oval(cx: float, cy: float, rx: float, ry: float, n: int = 36) -> list[tuple[float, float]]:
    return [
        (cx + rx * math.cos(2 * math.pi * i / n), cy + ry * W / H * math.sin(2 * math.pi * i / n))
        for i in range(n + 1)
    ]


def _lantern_layers() -> list[dict]:
    return [
        {
            "name": "Warm Glow",
            "opacity": 0.45,
            "strokes": [stroke("#fde68a", circle(0.5, 0.54, 0.2), 2, "#fef3c7")],
        },
        {
            "name": "Lantern Body",
            "strokes": [
                stroke("#78350f", [(0.44, 0.28), (0.56, 0.28), (0.55, 0.33), (0.45, 0.33), (0.44, 0.28)], 4, "#451a03"),
                stroke("#9a3412", _oval(0.5, 0.52, 0.13, 0.17), 5, "#fb923c"),
                stroke("#c2410c", [(0.42, 0.4), (0.5, 0.37), (0.58, 0.4)], 3),
                stroke("#c2410c", [(0.38, 0.52), (0.5, 0.49), (0.62, 0.52)], 3),
                stroke("#c2410c", [(0.42, 0.64), (0.5, 0.61), (0.58, 0.64)], 3),
                stroke("#78350f", [(0.45, 0.7), (0.55, 0.7), (0.54, 0.75), (0.46, 0.75), (0.45, 0.7)], 4, "#451a03"),
            ],
        },
        {
            "name": "Handle",
            "strokes": [
                stroke("#451a03", [(0.44, 0.28), (0.46, 0.17), (0.5, 0.14), (0.54, 0.17), (0.56, 0.28)], 5),
                stroke("#dc2626", [(0.5, 0.75), (0.5, 0.87)], 7),
            ],
        },
    ]


def _slime_layers() -> list[dict]:
    body = [
        (0.32, 0.68), (0.31, 0.52), (0.37, 0.36), (0.5, 0.3),
        (0.63, 0.36), (0.69, 0.52), (0.68, 0.68), (0.5, 0.72), (0.32, 0.68),
    ]
    return [
        {
            "name": "Body",
            "strokes": [stroke("#0f766e", body, 6, "#2dd4bf")],
        },
        {
            "name": "Shine",
            "opacity": 0.85,
            "strokes": [
                stroke("#ccfbf1", _oval(0.41, 0.41, 0.04, 0.025), 2, "#f0fdfa"),
                stroke("#ccfbf1", circle(0.37, 0.48, 0.015), 2, "#f0fdfa"),
            ],
        },
        {
            "name": "Face",
            "strokes": [
                stroke("#134e4a", [(0.43, 0.5)], 14),
                stroke("#134e4a", [(0.57, 0.5)], 14),
                stroke("#134e4a", [(0.46, 0.57), (0.5, 0.61), (0.54, 0.57)], 4),
            ],
        },
    ]


def _campfire_layers() -> list[dict]:
    return [
        {
            "name": "Logs",
            "strokes": [
                stroke("#451a03", [(0.34, 0.78), (0.66, 0.66)], 18),
                stroke("#78350f", [(0.34, 0.66), (0.66, 0.78)], 18),
            ],
        },
        {
            "name": "Outer Flame",
            "strokes": [
                stroke("#ea580c", [(0.38, 0.68), (0.39, 0.45), (0.5, 0.2), (0.61, 0.45), (0.62, 0.68), (0.38, 0.68)], 5, "#f97316"),
            ],
        },
        {
            "name": "Inner Flame",
            "strokes": [
                stroke("#f59e0b", [(0.43, 0.67), (0.45, 0.49), (0.5, 0.34), (0.55, 0.49), (0.57, 0.67), (0.43, 0.67)], 3, "#fde047"),
            ],
        },
        {
            "name": "Embers",
            "strokes": [
                stroke("#fb923c", [(0.42, 0.24)], 7),
                stroke("#fde047", [(0.56, 0.18)], 6),
                stroke("#f97316", [(0.48, 0.12)], 5),
            ],
        },
    ]


def _paper_plane_layers() -> list[dict]:
    return [
        {
            "name": "Motion Trail",
            "opacity": 0.65,
            "strokes": [
                stroke("#94a3b8", [(0.14, 0.72), (0.24, 0.64), (0.33, 0.58)], 4),
                stroke("#cbd5e1", [(0.18, 0.8), (0.28, 0.72)], 3),
            ],
        },
        {
            "name": "Paper Plane",
            "strokes": [
                stroke("#334155", [(0.34, 0.48), (0.8, 0.26), (0.56, 0.66), (0.34, 0.48)], 5, "#f8fafc"),
                stroke("#475569", [(0.47, 0.56), (0.8, 0.26), (0.52, 0.69), (0.47, 0.56)], 4, "#cbd5e1"),
                stroke("#64748b", [(0.47, 0.56), (0.8, 0.26)], 3),
            ],
        },
    ]


def _moon_strokes() -> list[dict]:
    dots = [(0.44, 0.42, 0.03), (0.56, 0.46, 0.025), (0.48, 0.58, 0.028), (0.58, 0.6, 0.02), (0.4, 0.55, 0.018)]
    return [
        stroke("#a8a29e", circle(0.5, 0.5, 0.15), 5, "#fef3c7"),
        *(stroke("#a8a29e", circle(x, y, r), 3, "#e7e5e4") for x, y, r in dots),
    ]


def _saucer_strokes() -> list[dict]:
    return [
        stroke("#475569", [(0.3, 0.55), (0.4, 0.48), (0.6, 0.48), (0.7, 0.55), (0.6, 0.62), (0.4, 0.62), (0.3, 0.55)], 5, "#cbd5e1"),
        stroke("#0369a1", [(0.42, 0.49), (0.45, 0.4), (0.55, 0.4), (0.58, 0.49)], 4, "#bae6fd"),
    ]


PREBAKED: list[dict] = [
    {
        "slug": "little-fox",
        "name": "Little Fox",
        "type": "character",
        "description": "Friendly orange woodland fox with curled tail, layered rough/color/line sheets.",
        "tags": ["fox", "character", "animal", "woodland"],
        "layers": fox_versions()[-1],
    },
    {
        "slug": "bouncy-slime",
        "name": "Bouncy Slime",
        "type": "character",
        "description": "Cheerful teal slime character with separate highlight and expression layers.",
        "tags": ["slime", "mascot", "character", "teal"],
        "layers": _slime_layers(),
    },
    {
        "slug": "red-rocket",
        "name": "Red Rocket",
        "type": "prop",
        "description": "Retro red spaceship with round porthole window, side fins, and orange thruster flame.",
        "tags": ["rocket", "space", "prop", "red"],
        "layers": [{"name": "Rocket", "strokes": rocket()}],
    },
    {
        "slug": "flying-saucer",
        "name": "Flying Saucer",
        "type": "prop",
        "description": "Silver UFO spaceship with a sky-blue glass dome, ready for sci-fi scenes.",
        "tags": ["spaceship", "ufo", "space", "prop"],
        "layers": [{"name": "Saucer", "strokes": _saucer_strokes()}],
    },
    {
        "slug": "cozy-lantern",
        "name": "Cozy Lantern",
        "type": "prop",
        "description": "Glowing orange paper lantern with separate ambient glow and tassel handle.",
        "tags": ["lantern", "light", "cozy", "prop"],
        "layers": _lantern_layers(),
    },
    {
        "slug": "paper-plane",
        "name": "Paper Plane",
        "type": "prop",
        "description": "Crisp folded origami paper airplane with subtle speed trail strokes.",
        "tags": ["plane", "paper", "flying", "prop"],
        "layers": _paper_plane_layers(),
    },
    {
        "slug": "little-cottage",
        "name": "Little Cottage",
        "type": "prop",
        "description": "Small pink-walled cottage with a warm red roof for village or forest scenes.",
        "tags": ["house", "cottage", "home", "prop"],
        "layers": [{"name": "Cottage", "strokes": house()}],
    },
    {
        "slug": "full-moon",
        "name": "Full Moon",
        "type": "prop",
        "description": "Pale yellow glowing moon with soft craters for nighttime sky layers.",
        "tags": ["moon", "night", "sky", "prop"],
        "layers": [{"name": "Moon", "strokes": _moon_strokes()}],
    },
    {
        "slug": "campfire-spark",
        "name": "Campfire Spark",
        "type": "fx",
        "description": "Layered campfire effect with crossed logs, outer/inner flames, and rising embers.",
        "tags": ["fire", "campfire", "fx", "glow"],
        "layers": _campfire_layers(),
    },
    {
        "slug": "pine-tree",
        "name": "Pine Tree",
        "type": "environment",
        "description": "Two-tier evergreen pine tree with separate trunk and foliage layers.",
        "tags": ["tree", "forest", "pine", "backdrop"],
        "layers": [{"name": "Trunk", "strokes": pine()[:1]}, {"name": "Needles", "strokes": pine()[1:]}],
    },
    {
        "slug": "rolling-hills",
        "name": "Rolling Hills",
        "type": "environment",
        "description": "Sunlit green hills under a bright yellow sun for calm daytime backdrops.",
        "tags": ["hills", "sunny", "backdrop", "day"],
        "layers": [{"name": "Sun", "strokes": hills()[1:]}, {"name": "Hills", "strokes": hills()[:1]}],
    },
    {
        "slug": "city-skyline",
        "name": "City Skyline",
        "type": "environment",
        "description": "Clean slate-gray silhouette skyline of tall and short city buildings.",
        "tags": ["city", "buildings", "skyline", "backdrop"],
        "layers": [{"name": "Skyline", "strokes": city()}],
    },
]

PREBAKED_BY_SLUG: dict[str, dict] = {item["slug"]: item for item in PREBAKED}


def prebaked_summary(item: dict, *, imported_id: str | None = None) -> dict:
    layers = [Layer.model_validate(layer) for layer in item["layers"]]
    stats = art_stats(layers)
    return {
        "slug": item["slug"],
        "name": item["name"],
        "type": item["type"],
        "description": item["description"],
        "tags": item["tags"],
        "layer_count": len(layers),
        "stats": stats,
        "image_url": f"/api/catalog/{item['slug']}/image",
        "imported_id": imported_id,
    }


@lru_cache(maxsize=32)
def prebaked_png(slug: str) -> bytes | None:
    item = PREBAKED_BY_SLUG.get(slug)
    if item is None:
        return None
    layers = [Layer.model_validate(layer) for layer in item["layers"]]
    return png_bytes(render_image(layers))
