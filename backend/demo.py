"""Demo assets: a small library with versions, a near-duplicate, environments, and a fox drawn in three passes.

``python -m backend.seed_demo`` creates it through the running API (billable Voyage and Gemini calls).
``backend.smoke_test`` reuses the same builders under throwaway names.
"""

import json
import os
from datetime import datetime, timezone
import math
import time
import urllib.error
import urllib.request

BASE = f"http://127.0.0.1:{os.environ.get('PORT', '8000')}"
W, H = 1000, 650
HEADERS: dict[str, str] = {}  # who these scripts act as (see act_as / sign_in)


def act_as(owner: str) -> None:
    """Act as a named library from inside the container (loopback + the server-derived service key)."""
    from backend.auth import service_key
    HEADERS.clear()
    HEADERS.update({"X-Underdraw-Service": service_key(), "X-Underdraw-Owner": owner})


def sign_in(name: str = "underdraw-smoke") -> str:
    """A real m-stash member, exactly like the browser: log in, or sign up the first time.

    The password is derived from a server-side secret, so the account is stable and nothing is committed.
    """
    import hashlib
    api, key = os.environ.get("MSTASH_API", "https://m-stash.onrender.com"), os.environ["MSTASH_APP_KEY"]
    email = f"{name}@example.com"
    password = hashlib.sha256(f"{name}:{os.environ['VOYAGE_API_KEY']}".encode()).hexdigest()[:32]

    def post(path: str, body: dict) -> tuple[int, dict]:
        req = urllib.request.Request(api + path, data=json.dumps(body).encode(), method="POST",
                                     headers={"X-M-Stash-App": key, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=90) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as exc:
            return exc.code, {}

    status, body = post("/v1/auth/login", {"email": email, "password": password})
    if status == 401:
        status, body = post("/v1/auth/signup", {"email": email, "password": password, "username": name})
    if status not in (200, 201) or not body.get("token"):
        raise RuntimeError(f"m-stash sign-in for {email} failed with {status}.")
    HEADERS.clear()
    HEADERS["Authorization"] = f"Bearer {body['token']}"
    return email


def call(method: str, path: str, payload: dict | None = None) -> dict:
    data = json.dumps(payload).encode() if payload is not None else None
    headers = {**HEADERS, **({"Content-Type": "application/json"} if data is not None else {})}
    req = urllib.request.Request(BASE + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=180) as response:
            return json.load(response) if response.status != 204 else {}
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"{method} {path} failed with {exc.code}: {exc.read()[:300]!r}") from None


def stroke(color: str, points: list[tuple[float, float]], width: float = 6, fill: str | None = None) -> dict:
    return {"color": color, "width": width, "erase": False, "fill": fill,
            "points": [{"x": x, "y": y, "pressure": 0.75} for x, y in points]}


def circle(cx: float, cy: float, r: float, n: int = 36) -> list[tuple[float, float]]:
    return [(cx + r * math.cos(2 * math.pi * i / n), cy + r * W / H * math.sin(2 * math.pi * i / n))
            for i in range(n + 1)]


def rocket(color: str = "#dc2626", flame: str = "#f97316", window: str = "#38bdf8", skinny: float = 1.0) -> list[dict]:
    w = 0.08 * skinny
    return [
        stroke(color, [(0.5 - w, 0.75), (0.5 - w, 0.35), (0.5, 0.12), (0.5 + w, 0.35), (0.5 + w, 0.75), (0.5 - w, 0.75)], 6, color),
        stroke(color, [(0.5 - w, 0.62), (0.5 - w - 0.06, 0.8), (0.5 - w, 0.75)], 6, color),
        stroke(color, [(0.5 + w, 0.62), (0.5 + w + 0.06, 0.8), (0.5 + w, 0.75)], 6, color),
        stroke("#1e293b", circle(0.5, 0.42, 0.035), 4, window),
        stroke(flame, [(0.47, 0.77), (0.5, 0.93), (0.53, 0.77)], 8),
    ]


def pine(color: str = "#166534") -> list[dict]:
    return [
        stroke("#78350f", [(0.5, 0.92), (0.5, 0.7)], 16),
        stroke(color, [(0.5, 0.1), (0.3, 0.42), (0.7, 0.42), (0.5, 0.1)], 5, "#22c55e"),
        stroke(color, [(0.5, 0.3), (0.25, 0.72), (0.75, 0.72), (0.5, 0.3)], 5, "#16a34a"),
    ]


def hills() -> list[dict]:
    return [stroke("#15803d", [(0, 0.85), (0.2, 0.7), (0.45, 0.82), (0.7, 0.68), (1, 0.8), (1, 1), (0, 1), (0, 0.85)], 4, "#86efac"),
            stroke("#eab308", circle(0.85, 0.15, 0.06), 4, "#fde047")]


def city() -> list[dict]:
    outline = [(0, 1), (0, 0.6), (0.1, 0.6), (0.1, 0.45), (0.2, 0.45), (0.2, 0.7), (0.32, 0.7), (0.32, 0.5), (0.42, 0.5),
               (0.42, 0.8), (0.55, 0.8), (0.55, 0.55), (0.7, 0.55), (0.7, 0.75), (1, 0.75), (1, 1), (0, 1)]
    return [stroke("#334155", outline, 4, "#94a3b8")]


def house() -> list[dict]:
    return [stroke("#7f1d1d", [(0.55, 0.9), (0.55, 0.6), (0.7, 0.45), (0.85, 0.6), (0.85, 0.9), (0.55, 0.9)], 5, "#fca5a5")]


def build(suffix: str = "", tags: list[str] | None = None, skip: set[str] | frozenset = frozenset()) -> dict:
    """Creates the demo's props and environments (named with ``suffix``), except names in ``skip``. Returns them by key."""
    tags = tags or []

    def asset(key: str, name: str, kind: str, description: str, layers: list[dict], words: list[str]) -> tuple[str, dict] | None:
        if name + suffix in skip:
            return None
        return key, call("POST", "/api/assets", {"name": name + suffix, "type": kind, "tags": [*words, *tags],
                                                  "description": description, "layers": layers})

    return dict(item for item in [
        asset("rocket", "Red Rocket", "prop", "The hero's rocket: red body, round blue window, orange flame.",
              [{"name": "Rocket", "strokes": rocket()}], ["rocket", "prop"]),
        asset("pine", "Pine Tree", "environment", "Two-tier pine used across the forest sequences.",
              [{"name": "Trunk", "strokes": pine()[:1]}, {"name": "Needles", "strokes": pine()[1:]}], ["tree", "forest"]),
        asset("hills", "Rolling Hills", "environment", "Green hills under a yellow sun: a calm daytime backdrop.",
              [{"name": "Sun", "strokes": hills()[1:]}, {"name": "Hills", "strokes": hills()[:1]}], ["hills", "backdrop", "day"]),
        asset("city", "City Skyline", "environment", "A gray skyline of tall and short buildings.",
              [{"name": "Skyline", "strokes": city()}], ["city", "buildings", "backdrop"]),
        asset("house", "Little Cottage", "prop", "A small red-roofed cottage with a pink wall.",
              [{"name": "Cottage", "strokes": house()}], ["house", "home"]),
    ] if item)


def pattern_set(skip: set[str] | frozenset = frozenset()) -> list[str]:
    """Assets that give Patterns something to find: a moon and a pizza look alike but mean different things; a flying
    saucer means what the rocket means but looks nothing like it."""
    dots = [(0.44, 0.42, 0.03), (0.56, 0.46, 0.025), (0.48, 0.58, 0.028), (0.58, 0.6, 0.02), (0.4, 0.55, 0.018)]
    made = []
    for name, kind, description, words, strokes in [
        ("Full Moon", "prop", "A pale full moon with gray craters, for night skies.", ["moon", "night", "sky"],
         [stroke("#a8a29e", circle(0.5, 0.5, 0.15), 5, "#fef3c7"), *(stroke("#a8a29e", circle(x, y, r), 3, "#e7e5e4") for x, y, r in dots)]),
        ("Pepperoni Pizza", "prop", "A whole pepperoni pizza, cheesy and round, for the diner scenes.", ["pizza", "food"],
         [stroke("#b45309", circle(0.5, 0.5, 0.15), 5, "#fde68a"), *(stroke("#991b1b", circle(x, y, r), 3, "#dc2626") for x, y, r in dots)]),
        ("Flying Saucer", "prop", "A silver spaceship with a glass dome, blasting off into space.", ["spaceship", "space", "prop"],
         [stroke("#475569", [(0.3, 0.55), (0.4, 0.48), (0.6, 0.48), (0.7, 0.55), (0.6, 0.62), (0.4, 0.62), (0.3, 0.55)], 5, "#cbd5e1"),
          stroke("#0369a1", [(0.42, 0.49), (0.45, 0.4), (0.55, 0.4), (0.58, 0.49)], 4, "#bae6fd")]),
    ]:
        if name not in skip:
            call("POST", "/api/assets", {"name": name, "type": kind, "tags": words, "description": description,
                                         "layers": [{"name": name, "strokes": strokes}]})
            made.append(name)
    return made


def redesign_rocket(asset: dict) -> dict:
    """Version 2 of the rocket: a taller nose. Every version stays in its history (and exports)."""
    strokes = rocket(skinny=0.9)
    strokes[0]["points"][2]["y"] = 0.06
    return call("PUT", f"/api/assets/{asset['id']}", {
        "name": asset["name"], "type": asset["type"], "tags": asset["tags"],
        "description": "The hero's rocket, v2: taller nose cone after the design review.",
        "layers": [{"name": "Rocket", "strokes": strokes}]})


def wait_until_found(asset_id: str, body: dict, view: str = "look", timeout: float = 90) -> dict:
    """Vector indexing is eventually consistent; poll a perspectives search until the asset shows up in ``view``."""
    deadline = time.monotonic() + timeout
    while True:
        result = call("POST", "/api/assets/search", body)
        if any(hit["id"] == asset_id for hit in result["views"].get(view, [])):
            return result
        if time.monotonic() > deadline:
            raise RuntimeError(f"Asset {asset_id} never appeared in the {view!r} view.")
        time.sleep(3)


def remove(made: dict) -> None:
    for asset in made.values():
        call("DELETE", f"/api/assets/{asset['id']}")


def fox_versions() -> list[list[dict]]:
    """A doodle with low potential grows up: rough pencil (v1), clean line (v2), color and finishing (v3).

    Every stroke carries its place in the drawing order (seq) and how long it took (ms), so the studio can
    replay the process; two whiskers in v3 are accepted AI strokes, marked as such.
    """
    seq = iter(range(1, 1000))

    def mark(item: dict, ms: int, **extra) -> dict:
        return {**item, "seq": next(seq), "ms": ms, **extra}

    def oval(cx: float, cy: float, rx: float, ry: float, wobble: float = 0.0) -> list[tuple[float, float]]:
        return [(cx + rx * (1 + wobble * math.sin(5 * t)) * math.cos(t), cy + ry * W / H * (1 + wobble * math.cos(3 * t)) * math.sin(t))
                for t in (2 * math.pi * i / 40 for i in range(41))]

    ears = ([(0.43, 0.27), (0.42, 0.1), (0.48, 0.22), (0.43, 0.27)], [(0.57, 0.27), (0.58, 0.1), (0.52, 0.22), (0.57, 0.27)])
    tail = [(0.58, 0.8), (0.7, 0.78), (0.78, 0.62), (0.74, 0.45), (0.7, 0.58), (0.64, 0.7), (0.58, 0.8)]
    pencil = "#64748b"
    rough = [mark(stroke(pencil, oval(0.5, 0.33, 0.095, 0.08, 0.08), 3), 2100), mark(stroke(pencil, ears[0], 3), 900),
             mark(stroke(pencil, ears[1], 3), 800), mark(stroke(pencil, oval(0.5, 0.62, 0.12, 0.14, 0.06), 3), 2600)]
    v1 = [{"name": "Rough", "strokes": rough}]

    line = "#9a3412"
    clean = [mark(stroke(line, oval(0.5, 0.62, 0.11, 0.14), 5), 2400), mark(stroke(line, tail, 5), 1900),
             mark(stroke(line, oval(0.5, 0.33, 0.09, 0.075), 5), 2200), mark(stroke(line, ears[0], 5), 1100),
             mark(stroke(line, ears[1], 5), 1000), mark(stroke("#1c1917", [(0.465, 0.32)], 9), 150),
             mark(stroke("#1c1917", [(0.535, 0.32)], 9), 140), mark(stroke("#1c1917", [(0.5, 0.37)], 8), 120),
             mark(stroke(line, [(0.48, 0.39), (0.5, 0.4), (0.52, 0.39)], 3), 400)]
    v2 = [{"name": "Rough", "visible": False, "opacity": 0.4, "strokes": rough}, {"name": "Line", "strokes": clean}]

    orange, cream = "#fb923c", "#fff7ed"
    color = [mark(stroke(line, oval(0.5, 0.62, 0.11, 0.14), 2, orange), 1500), mark(stroke(line, tail, 2, orange), 1300),
             mark(stroke(line, [(0.7, 0.58), (0.74, 0.45), (0.78, 0.62), (0.72, 0.6), (0.7, 0.58)], 2, cream), 700),
             mark(stroke(cream, oval(0.5, 0.66, 0.06, 0.085), 2, cream), 900),
             mark(stroke(line, oval(0.5, 0.33, 0.09, 0.075), 2, orange), 1400),
             mark(stroke(line, ears[0], 2, orange), 600), mark(stroke(line, ears[1], 2, orange), 550),
             mark(stroke(cream, oval(0.5, 0.355, 0.045, 0.03), 2, cream), 500)]
    whiskers = [mark(stroke("#44403c", [(0.475, 0.37), (0.41, 0.355)], 2), 0, ai=True),
                mark(stroke("#44403c", [(0.525, 0.37), (0.59, 0.355)], 2), 0, ai=True)]
    v3 = [{"name": "Rough", "visible": False, "opacity": 0.4, "strokes": rough}, {"name": "Color", "strokes": color},
          {"name": "Line", "strokes": clean + whiskers}]
    return [v1, v2, v3]


def seed_fox(name: str = "Little Fox") -> dict:
    """Saves the fox three times, so its Evolution, replay, and art math have a story to tell."""
    stamp = datetime.now(timezone.utc).isoformat()
    v1, v2, v3 = fox_versions()
    base = {"name": name, "type": "character", "tags": ["fox", "character", "animal"],
            "description": "Started as a four-stroke doodle; cleaned up, then colored."}
    asset = call("POST", "/api/assets", {**base, "layers": v1, "history": [
        {"at": stamp, "by": "artist", "action": "Drew", "detail": "4 strokes and shapes by hand"}]})
    call("PUT", f"/api/assets/{asset['id']}", {**base, "layers": v2, "history": [
        {"at": stamp, "by": "artist", "action": "Drew", "detail": "9 strokes and shapes by hand (clean line over the rough)"}]})
    return call("PUT", f"/api/assets/{asset['id']}", {**base, "layers": v3, "history": [
        {"at": stamp, "by": "artist", "action": "Drew", "detail": "8 color fills by hand"},
        {"at": stamp, "by": "ai", "action": "Fix a spot", "detail": '"add whiskers": 2 strokes on "Line"'}]})
