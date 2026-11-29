"""Pre-baked starter assets that ship with Underdraw so every user can browse, remix, and import right away."""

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


def _arc(cx: float, cy: float, rx: float, ry: float, a0: float, a1: float, n: int = 20) -> list[tuple[float, float]]:
    return [
        (cx + rx * math.cos(a0 + (a1 - a0) * i / n), cy + ry * W / H * math.sin(a0 + (a1 - a0) * i / n))
        for i in range(n + 1)
    ]


def _ghost_layers() -> list[dict]:
    sheet = [
        (0.34, 0.76), (0.34, 0.46),
        *_arc(0.5, 0.46, 0.16, 0.21, math.pi, 2 * math.pi, 24),
        (0.66, 0.76), (0.6, 0.7), (0.54, 0.77), (0.48, 0.7), (0.42, 0.77), (0.34, 0.76),
    ]
    return [
        {"name": "Shadow", "opacity": 0.45, "strokes": [stroke("#cbd5e1", _oval(0.5, 0.84, 0.14, 0.025), 2, "#cbd5e1")]},
        {"name": "Sheet", "strokes": [stroke("#475569", sheet, 5, "#f8fafc")]},
        {
            "name": "Face",
            "strokes": [
                stroke("#1e293b", _oval(0.44, 0.44, 0.022, 0.024), 3, "#1e293b"),
                stroke("#1e293b", _oval(0.56, 0.44, 0.022, 0.024), 3, "#1e293b"),
                stroke("#f472b6", _oval(0.39, 0.49, 0.02, 0.01), 2, "#fbcfe8"),
                stroke("#f472b6", _oval(0.61, 0.49, 0.02, 0.01), 2, "#fbcfe8"),
                stroke("#1e293b", _arc(0.5, 0.5, 0.03, 0.022, 0.15 * math.pi, 0.85 * math.pi), 4),
            ],
        },
    ]


def _cat_layers() -> list[dict]:
    return [
        {
            "name": "Tail",
            "strokes": [
                stroke("#9a3412", [(0.62, 0.73), (0.74, 0.71), (0.79, 0.58), (0.74, 0.49)], 12),
                stroke("#fb923c", [(0.62, 0.73), (0.74, 0.71), (0.79, 0.58), (0.74, 0.49)], 8),
            ],
        },
        {
            "name": "Body & Head",
            "strokes": [
                stroke("#9a3412", _oval(0.5, 0.64, 0.14, 0.11), 5, "#fb923c"),
                stroke("#9a3412", [(0.38, 0.36), (0.37, 0.2), (0.46, 0.3)], 5, "#fb923c"),
                stroke("#9a3412", [(0.62, 0.36), (0.63, 0.2), (0.54, 0.3)], 5, "#fb923c"),
                stroke("#9a3412", _oval(0.5, 0.41, 0.12, 0.08), 5, "#fdba74"),
            ],
        },
        {
            "name": "Face",
            "strokes": [
                stroke("#431407", _arc(0.45, 0.4, 0.025, 0.014, math.pi * 1.1, math.pi * 1.9), 4),
                stroke("#431407", _arc(0.55, 0.4, 0.025, 0.014, math.pi * 1.1, math.pi * 1.9), 4),
                stroke("#be123c", [(0.49, 0.43), (0.51, 0.43), (0.5, 0.445), (0.49, 0.43)], 3, "#fb7185"),
                stroke("#7c2d12", [(0.42, 0.43), (0.33, 0.41)], 2),
                stroke("#7c2d12", [(0.42, 0.45), (0.33, 0.46)], 2),
                stroke("#7c2d12", [(0.58, 0.43), (0.67, 0.41)], 2),
                stroke("#7c2d12", [(0.58, 0.45), (0.67, 0.46)], 2),
            ],
        },
    ]


def _frog_layers() -> list[dict]:
    return [
        {
            "name": "Body",
            "strokes": [
                stroke("#14532d", _oval(0.36, 0.68, 0.055, 0.03), 4, "#22c55e"),
                stroke("#14532d", _oval(0.64, 0.68, 0.055, 0.03), 4, "#22c55e"),
                stroke("#14532d", _oval(0.5, 0.56, 0.16, 0.12), 5, "#4ade80"),
                stroke("#86efac", _oval(0.5, 0.61, 0.1, 0.065), 2, "#dcfce7"),
            ],
        },
        {
            "name": "Eyes & Smile",
            "strokes": [
                stroke("#14532d", circle(0.41, 0.36, 0.055), 5, "#ffffff"),
                stroke("#14532d", circle(0.59, 0.36, 0.055), 5, "#ffffff"),
                stroke("#052e16", [(0.41, 0.36)], 14),
                stroke("#052e16", [(0.59, 0.36)], 14),
                stroke("#f472b6", _oval(0.37, 0.5, 0.025, 0.012), 2, "#fbcfe8"),
                stroke("#f472b6", _oval(0.63, 0.5, 0.025, 0.012), 2, "#fbcfe8"),
                stroke("#14532d", _arc(0.5, 0.47, 0.075, 0.04, 0.1 * math.pi, 0.9 * math.pi), 4),
            ],
        },
    ]


def _robot_layers() -> list[dict]:
    box = lambda x0, y0, x1, y1: [(x0, y0), (x1, y0), (x1, y1), (x0, y1), (x0, y0)]  # noqa: E731
    return [
        {
            "name": "Antenna & Limbs",
            "strokes": [
                stroke("#334155", [(0.5, 0.24), (0.5, 0.14)], 6),
                stroke("#b45309", circle(0.5, 0.12, 0.022), 4, "#fbbf24"),
                stroke("#334155", [(0.36, 0.54), (0.28, 0.62)], 10),
                stroke("#334155", [(0.64, 0.54), (0.72, 0.62)], 10),
                stroke("#334155", [(0.44, 0.72), (0.44, 0.84)], 12),
                stroke("#334155", [(0.56, 0.72), (0.56, 0.84)], 12),
            ],
        },
        {
            "name": "Chassis",
            "strokes": [
                stroke("#1e293b", box(0.38, 0.24, 0.62, 0.45), 5, "#94a3b8"),
                stroke("#1e293b", box(0.36, 0.48, 0.64, 0.72), 5, "#64748b"),
                stroke("#0f766e", box(0.42, 0.53, 0.58, 0.65), 3, "#2dd4bf"),
            ],
        },
        {
            "name": "Visor",
            "strokes": [
                stroke("#0f172a", box(0.41, 0.29, 0.59, 0.39), 3, "#1e293b"),
                stroke("#38bdf8", [(0.45, 0.34)], 10),
                stroke("#38bdf8", [(0.55, 0.34)], 10),
            ],
        },
    ]


def _wizard_hat_layers() -> list[dict]:
    return [
        {
            "name": "Cone & Brim",
            "strokes": [
                stroke("#1e1b4b", [(0.36, 0.68), (0.49, 0.16), (0.56, 0.25), (0.54, 0.35), (0.64, 0.68), (0.36, 0.68)], 5, "#4338ca"),
                stroke("#1e1b4b", _oval(0.5, 0.7, 0.24, 0.055), 5, "#312e81"),
            ],
        },
        {
            "name": "Band & Stars",
            "strokes": [
                stroke("#b45309", [(0.37, 0.63), (0.63, 0.63), (0.64, 0.68), (0.36, 0.68), (0.37, 0.63)], 3, "#f59e0b"),
                stroke("#fde047", [(0.48, 0.36)], 9),
                stroke("#fde047", [(0.54, 0.49)], 7),
                stroke("#fde047", [(0.43, 0.51)], 6),
            ],
        },
    ]


def _potion_layers() -> list[dict]:
    return [
        {
            "name": "Flask",
            "strokes": [
                stroke("#78350f", [(0.46, 0.18), (0.54, 0.18), (0.53, 0.27), (0.47, 0.27), (0.46, 0.18)], 4, "#d97706"),
                stroke("#334155", [(0.45, 0.27), (0.55, 0.27), (0.54, 0.42), (0.46, 0.42), (0.45, 0.27)], 5, "#e0f2fe"),
                stroke("#334155", circle(0.5, 0.6, 0.155), 5, "#e0f2fe"),
            ],
        },
        {
            "name": "Elixir",
            "strokes": [
                stroke("#6d28d9", [(0.36, 0.58), (0.64, 0.58), *_arc(0.5, 0.6, 0.14, 0.14 * W / H, 0, math.pi, 24), (0.36, 0.58)], 3, "#8b5cf6"),
                stroke("#c4b5fd", circle(0.46, 0.65, 0.018), 2, "#ddd6fe"),
                stroke("#c4b5fd", circle(0.54, 0.61, 0.012), 2, "#ddd6fe"),
            ],
        },
        {
            "name": "Glass Shine",
            "opacity": 0.8,
            "strokes": [stroke("#ffffff", _arc(0.5, 0.6, 0.12, 0.12 * W / H, math.pi * 1.1, math.pi * 1.45, 12), 6)],
        },
    ]


def _chest_layers() -> list[dict]:
    box = lambda x0, y0, x1, y1: [(x0, y0), (x1, y0), (x1, y1), (x0, y1), (x0, y0)]  # noqa: E731
    return [
        {
            "name": "Wood Body",
            "strokes": [
                stroke("#451a03", box(0.3, 0.48, 0.7, 0.78), 5, "#92400e"),
                stroke("#451a03", [(0.3, 0.48), (0.34, 0.34), (0.66, 0.34), (0.7, 0.48), (0.3, 0.48)], 5, "#b45309"),
            ],
        },
        {
            "name": "Gold Trim",
            "strokes": [
                stroke("#92400e", box(0.35, 0.34, 0.39, 0.78), 3, "#fbbf24"),
                stroke("#92400e", box(0.61, 0.34, 0.65, 0.78), 3, "#fbbf24"),
                stroke("#92400e", box(0.3, 0.46, 0.7, 0.51), 3, "#f59e0b"),
                stroke("#78350f", box(0.47, 0.44, 0.53, 0.56), 4, "#fde047"),
            ],
        },
    ]


def _camera_layers() -> list[dict]:
    box = lambda x0, y0, x1, y1: [(x0, y0), (x1, y0), (x1, y1), (x0, y1), (x0, y0)]  # noqa: E731
    return [
        {
            "name": "Body",
            "strokes": [
                stroke("#1e293b", box(0.34, 0.29, 0.43, 0.36), 4, "#cbd5e1"),
                stroke("#1e293b", box(0.6, 0.31, 0.66, 0.36), 4, "#dc2626"),
                stroke("#0f172a", box(0.28, 0.36, 0.72, 0.72), 5, "#334155"),
                stroke("#0f172a", box(0.28, 0.36, 0.72, 0.46), 4, "#e2e8f0"),
            ],
        },
        {
            "name": "Lens",
            "strokes": [
                stroke("#0f172a", circle(0.5, 0.56, 0.115), 5, "#94a3b8"),
                stroke("#0f172a", circle(0.5, 0.56, 0.08), 4, "#0f172a"),
                stroke("#38bdf8", circle(0.5, 0.56, 0.048), 3, "#0284c7"),
                stroke("#ffffff", circle(0.475, 0.53, 0.014), 2, "#ffffff"),
            ],
        },
    ]


def _lightning_layers() -> list[dict]:
    bolt = [(0.54, 0.12), (0.38, 0.5), (0.5, 0.5), (0.42, 0.88), (0.64, 0.42), (0.51, 0.42), (0.54, 0.12)]
    return [
        {"name": "Bolt", "strokes": [stroke("#b45309", bolt, 6, "#facc15")]},
        {
            "name": "Core & Sparks",
            "strokes": [
                stroke("#fef9c3", [(0.52, 0.22), (0.44, 0.47), (0.55, 0.46), (0.47, 0.74)], 5),
                stroke("#facc15", [(0.33, 0.34)], 7),
                stroke("#facc15", [(0.68, 0.58)], 7),
            ],
        },
    ]


def _splash_layers() -> list[dict]:
    return [
        {
            "name": "Wave",
            "strokes": [
                stroke("#0369a1", [(0.16, 0.76), (0.28, 0.54), (0.46, 0.34), (0.64, 0.36), (0.58, 0.48), (0.52, 0.56), (0.68, 0.72), (0.84, 0.76), (0.16, 0.76)], 5, "#38bdf8"),
            ],
        },
        {
            "name": "Foam & Drops",
            "strokes": [
                stroke("#0284c7", circle(0.66, 0.34, 0.025), 3, "#e0f2fe"),
                stroke("#0284c7", circle(0.73, 0.44, 0.018), 3, "#e0f2fe"),
                stroke("#0284c7", circle(0.39, 0.27, 0.014), 3, "#e0f2fe"),
                stroke("#ffffff", [(0.38, 0.46), (0.48, 0.37), (0.59, 0.38)], 7),
            ],
        },
    ]


def _desert_layers() -> list[dict]:
    return [
        {
            "name": "Sky & Sun",
            "strokes": [
                stroke("#fed7aa", [(0, 0), (1, 0), (1, 1), (0, 1), (0, 0)], 1, "#ffedd5"),
                stroke("#ea580c", circle(0.76, 0.24, 0.07), 3, "#fb923c"),
            ],
        },
        {
            "name": "Dunes",
            "strokes": [
                stroke("#d97706", [(0, 0.72), (0.3, 0.6), (0.65, 0.74), (1, 0.64), (1, 1), (0, 1), (0, 0.72)], 4, "#fcd34d"),
                stroke("#b45309", [(0, 0.86), (0.4, 0.76), (0.8, 0.88), (1, 0.82), (1, 1), (0, 1), (0, 0.86)], 4, "#f59e0b"),
            ],
        },
        {
            "name": "Cactus",
            "strokes": [
                stroke("#14532d", [(0.24, 0.8), (0.24, 0.48)], 18),
                stroke("#15803d", [(0.24, 0.64), (0.18, 0.64), (0.18, 0.54)], 11),
                stroke("#15803d", [(0.24, 0.59), (0.3, 0.59), (0.3, 0.51)], 11),
            ],
        },
    ]


def _snowy_peaks_layers() -> list[dict]:
    return [
        {
            "name": "Twilight Sky",
            "strokes": [
                stroke("#1e1b4b", [(0, 0), (1, 0), (1, 1), (0, 1), (0, 0)], 1, "#312e81"),
                stroke("#fef08a", circle(0.2, 0.22, 0.045), 3, "#fef9c3"),
            ],
        },
        {
            "name": "Peaks",
            "strokes": [
                stroke("#334155", [(0, 0.88), (0.22, 0.44), (0.4, 0.68), (0.62, 0.3), (0.82, 0.64), (1, 0.48), (1, 1), (0, 1), (0, 0.88)], 4, "#64748b"),
                stroke("#cbd5e1", [(0.55, 0.41), (0.62, 0.3), (0.69, 0.42), (0.64, 0.39), (0.61, 0.44), (0.55, 0.41)], 2, "#f8fafc"),
                stroke("#cbd5e1", [(0.17, 0.54), (0.22, 0.44), (0.27, 0.53), (0.22, 0.51), (0.17, 0.54)], 2, "#f8fafc"),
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
        "slug": "friendly-ghost",
        "name": "Friendly Ghost",
        "type": "character",
        "description": "Playful floating ghost with wavy hem, rosy cheeks, and soft shadow layer.",
        "tags": ["ghost", "spooky", "cute", "character"],
        "layers": _ghost_layers(),
    },
    {
        "slug": "sleepy-cat",
        "name": "Sleepy Cat",
        "type": "character",
        "description": "Curled orange tabby cat with pointed ears, whiskers, and crescent eyes.",
        "tags": ["cat", "animal", "cozy", "character"],
        "layers": _cat_layers(),
    },
    {
        "slug": "little-frog",
        "name": "Little Frog",
        "type": "character",
        "description": "Plump green pond frog with big top-set eyes and a wide cheerful smile.",
        "tags": ["frog", "animal", "pond", "character"],
        "layers": _frog_layers(),
    },
    {
        "slug": "tiny-robot",
        "name": "Tiny Robot",
        "type": "character",
        "description": "Retro boxy companion robot with glowing cyan visor eyes and antenna.",
        "tags": ["robot", "sci-fi", "mascot", "character"],
        "layers": _robot_layers(),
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
        "slug": "wizard-hat",
        "name": "Wizard Hat",
        "type": "prop",
        "description": "Pointed indigo wizard hat with golden band and shimmering star accents.",
        "tags": ["hat", "magic", "wizard", "prop"],
        "layers": _wizard_hat_layers(),
    },
    {
        "slug": "magic-potion",
        "name": "Magic Potion",
        "type": "prop",
        "description": "Corked round glass flask filled with bubbling violet elixir and glass shine.",
        "tags": ["potion", "magic", "bottle", "prop"],
        "layers": _potion_layers(),
    },
    {
        "slug": "treasure-chest",
        "name": "Treasure Chest",
        "type": "prop",
        "description": "Wooden treasure chest reinforced with golden straps and keyhole plate.",
        "tags": ["chest", "treasure", "fantasy", "prop"],
        "layers": _chest_layers(),
    },
    {
        "slug": "vintage-camera",
        "name": "Vintage Camera",
        "type": "prop",
        "description": "Classic rangefinder camera with layered glass lens rings and red shutter button.",
        "tags": ["camera", "retro", "photo", "prop"],
        "layers": _camera_layers(),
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
        "slug": "lightning-bolt",
        "name": "Lightning Bolt",
        "type": "fx",
        "description": "Jagged golden electric bolt with bright inner core and crackling sparks.",
        "tags": ["lightning", "electric", "storm", "fx"],
        "layers": _lightning_layers(),
    },
    {
        "slug": "splash-wave",
        "name": "Splash Wave",
        "type": "fx",
        "description": "Curling ocean wave crest with white seafoam highlights and water droplets.",
        "tags": ["water", "wave", "splash", "fx"],
        "layers": _splash_layers(),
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
    {
        "slug": "desert-dunes",
        "name": "Desert Dunes",
        "type": "environment",
        "description": "Warm sunset desert backdrop with golden sand dunes and a tall saguaro cactus.",
        "tags": ["desert", "dunes", "sunset", "backdrop"],
        "layers": _desert_layers(),
    },
    {
        "slug": "snowy-peaks",
        "name": "Snowy Peaks",
        "type": "environment",
        "description": "Twilight mountain range with snow-capped peaks under a pale crescent moon.",
        "tags": ["mountains", "snow", "night", "backdrop"],
        "layers": _snowy_peaks_layers(),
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
