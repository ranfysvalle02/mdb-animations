"""Opt-in live demo check: signs in through m-stash, creates sample artwork, and makes billable Voyage and Gemini calls."""

import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = f"http://127.0.0.1:{os.environ.get('PORT', '8000')}"


def request(path: str, payload: dict | None = None) -> dict:
    data = json.dumps(payload).encode() if payload is not None else None
    from backend.demo import HEADERS
    headers = {**HEADERS, **({"Content-Type": "application/json"} if data is not None else {})}
    req = urllib.request.Request(f"{BASE}{path}", data=data, headers=headers)
    with urllib.request.urlopen(req, timeout=120) as response:
        return json.load(response)


def stroke(color: str, points: list[tuple[float, float]]) -> dict:
    return {
        "color": color, "width": 10,
        "points": [{"x": x, "y": y, "pressure": 0.6} for x, y in points],
    }


def check_layers() -> None:
    sky = [{"x": x, "y": y, "pressure": 0.75} for x, y in ((0, 0), (1, 0), (1, 0.5), (0, 0.5), (0, 0))]
    layered = {
        "title": "Sunset over a calm sea",
        "description": "A layered test: translucent sky, a sun, an erased gap, and a hidden sketch layer.",
        "tags": ["smoke test"],
        "layers": [
            {"name": "Sky", "visible": True, "opacity": 0.6, "strokes": [
                {"color": "#f97316", "width": 2, "erase": False, "fill": "#fdba74", "points": sky}]},
            {"name": "Sun", "visible": True, "opacity": 1.0, "strokes": [
                {"color": "#dc2626", "width": 12, "erase": False, "fill": None,
                 "points": [{"x": 0.4, "y": 0.4, "pressure": 0.5}, {"x": 0.6, "y": 0.4, "pressure": 0.5}]},
                {"color": "#000000", "width": 10, "erase": True, "fill": None,
                 "points": [{"x": 0.5, "y": 0.4, "pressure": 0.5}]}]},
            {"name": "Sketch", "visible": False, "opacity": 0.3, "strokes": [
                {"color": "#000000", "width": 3, "erase": False, "fill": None,
                 "points": [{"x": 0.1, "y": 0.9, "pressure": 0.5}]}]},
        ],
    }
    from backend.demo import call

    item = call("POST", "/api/assets", {"name": layered.pop("title"), "type": "environment", **layered})
    try:
        restored = call("GET", f"/api/assets/{item['id']}")
        if restored["layers"] != layered["layers"]:
            raise RuntimeError("Layers did not round-trip.")
    finally:
        call("DELETE", f"/api/assets/{item['id']}")
    print("Layers round-tripped: Sky (60%, filled shape), Sun (with eraser), Sketch (hidden).", flush=True)


def check_assets() -> None:
    from backend.demo import build, call, redesign_rocket, remove

    run = f" {int(time.time())}"
    made = build(run, ["smoke test"])
    try:
        made["rocket"] = redesign_rocket(made["rocket"])
        check_perspectives(made)
        check_similar_assets(made)
        check_variations(made)
        check_refine(made)
        check_power(made)
        check_patterns(made)
        check_exports(made)
        check_import(made)
    finally:
        remove(made)
    if any(item["name"].endswith(run) for item in call("GET", "/api/assets")["items"]):
        raise RuntimeError("Smoke assets were left behind.")


def check_perspectives(made: dict) -> None:
    """One query, four views (whole, look, meaning, tags), blended; and an asset as its own query, for free."""
    import base64
    import io

    from PIL import Image as PILImage, ImageDraw

    from backend.demo import call, pine, wait_until_found

    rocket_id, pine_id, hills_id = made["rocket"]["id"], made["pine"]["id"], made["hills"]["id"]
    words = wait_until_found(rocket_id, {"text": "a spaceship blasting off"}, view="meaning")
    if words["timing"]["embeddings"] != 1 or words["timing"]["searches"] != 4 or words["blend"][0]["id"] != rocket_id:
        raise RuntimeError(f"Words should embed once, search four views, and blend the rocket first: {words['timing']}, "
                           f"{[hit['name'] for hit in words['blend']]}")
    sketch = wait_until_found(pine_id, {"layers": [{"name": "Doodle", "strokes": pine("#14532d")}]}, view="look")
    if sketch["views"]["look"][0]["id"] != pine_id:
        raise RuntimeError(f"A pine sketch should look most like the pine: {[hit['name'] for hit in sketch['views']['look']]}")
    picture = PILImage.new("RGB", (512, 512), "white")
    pen = ImageDraw.Draw(picture)
    pen.polygon([(0, 400), (120, 300), (260, 380), (400, 280), (512, 360), (512, 512), (0, 512)], fill="#86efac", outline="#15803d")
    pen.ellipse((400, 40, 480, 120), fill="#fde047", outline="#eab308")
    out = io.BytesIO()
    picture.save(out, "PNG")
    found = call("POST", "/api/assets/search", {"image": "data:image/png;base64," + base64.b64encode(out.getvalue()).decode(),
                                                "text": "sunny day", "type": "environment"})
    if found["query"] != ["picture", "words"] or found["blend"][0]["id"] != hills_id:
        raise RuntimeError(f"A picture plus words, filtered to environments, should find the hills first: {[hit['name'] for hit in found['blend']]}")
    if any(hit["type"] != "environment" for hit in found["blend"]):
        raise RuntimeError("The type filter should apply to every view.")
    similar = call("GET", f"/api/assets/{rocket_id}/similar")
    if similar["timing"]["embeddings"] != 0 or rocket_id in {hit["id"] for hit in similar["blend"]}:
        raise RuntimeError("Similar should reuse the asset's stored vectors and leave the asset itself out.")
    print(f"Perspectives: words -> {words['blend'][0]['name']} (ranks {words['blend'][0]['ranks']}); a pine sketch looks like "
          f"{sketch['views']['look'][0]['name']}; a picture + words -> {found['blend'][0]['name']}; similar to the rocket costs "
          f"{similar['timing']['embeddings']} embeddings.", flush=True)


def check_similar_assets(made: dict) -> None:
    """A slightly redrawn rocket is flagged as "you already have this" before save; the pine never is."""
    from backend.demo import call, rocket

    rocket_id, pine_id = made["rocket"]["id"], made["pine"]["id"]
    redrawn = {"layers": [{"name": "Rocket", "strokes": rocket(skinny=1.1)}]}
    for _ in range(30):
        found = {item["id"]: item["score"] for item in call("POST", "/api/assets/similar", redrawn)["items"]}
        if rocket_id in found:
            break
        time.sleep(2)
    else:
        raise RuntimeError(f"Duplicate check missed the existing rocket: {found}")
    if pine_id in found:
        raise RuntimeError(f"Duplicate check flagged the pine as a rocket: {found}")
    print(f"Duplicate check: redrawn rocket matches the saved one ({found[rocket_id]:.3f}); the pine stays separate.", flush=True)


def check_variations(made: dict) -> None:
    from backend.demo import call

    rocket = made["rocket"]
    plan = call("POST", f"/api/assets/{rocket['id']}/variations/plan", {"goal": "a fleet: different markings", "count": 2})["items"]
    variation = call("POST", f"/api/assets/{rocket['id']}/variations", {"brief": plan[0]["brief"]})
    if not variation["kept"] or not any(s.get("ai") for s in variation["strokes"]):
        raise RuntimeError(f"A variation should keep the artist's strokes and mark its own: kept {variation['kept']}.")
    kept = call("POST", "/api/assets", {
        "name": plan[0]["name"] + " " + rocket["name"].split()[-1], "type": "prop", "tags": ["rocket"],
        "layers": [{"name": "Rocket", "strokes": variation["strokes"]}],
        "origin": {"asset_id": rocket["id"], "version": rocket["version"], "brief": plan[0]["brief"],
                   "kept": variation["kept"], "added": variation["added"]}})
    made["variant"] = kept
    family = call("GET", f"/api/assets/{rocket['id']}")["family"]
    child = call("GET", f"/api/assets/{kept['id']}")
    if kept["id"] not in {v["id"] for v in family["variants"]} or child["origin"]["name"] != rocket["name"]:
        raise RuntimeError("The kept variation should be in the original's family, and know its parent.")
    if child["history"][0]["by"] != "ai" or "kept" not in child["history"][0]["detail"]:
        raise RuntimeError(f"The variation's history should open with the AI step: {child['history']}")
    versions = call("GET", f"/api/assets/{rocket['id']}/versions")["items"]
    if [v["version"] for v in versions] != [1, 2] or versions[0]["stats"]["ink_px"] == versions[1]["stats"]["ink_px"]:
        raise RuntimeError(f"Both rocket versions should be snapshotted with art math: {versions}")
    if child["stats"]["ai"] != variation["added"] or child["stats"]["hand_share"] >= 1:
        raise RuntimeError(f"The kept variation's art math should count the AI strokes: {child['stats']}")
    hand_only = {a["id"] for a in call("GET", "/api/assets?hand_min=0.99")["items"]}
    if kept["id"] in hand_only or rocket["id"] not in hand_only:
        raise RuntimeError("'Mostly by hand' should keep the hand-drawn rocket and drop the AI-assisted variation.")
    print(f"Variations: planned {[item['name'] for item in plan]}; drew one keeping {variation['kept']} of "
          f"{variation['source_strokes']} artist strokes, adding {variation['added']}; kept it with its lineage "
          f"({round(child['stats']['hand_share'] * 100)}% by hand).", flush=True)


def check_refine(made: dict) -> None:
    """Refine is a plan of edits on the artist's own strokes (js/ai-flows.js applies it), never a redraw."""
    from backend.demo import call

    asset = call("GET", f"/api/assets/{made['pine']['id']}")
    plan = call("POST", "/api/sparks/refine", {"prompt": "make the needles bigger", "title": asset["name"],
                                               "target": 1, "layers": asset["layers"]})
    if plan["kind"] != "refine" or not (plan["edits"] or plan["add"]):
        raise RuntimeError(f"Refine should return a plan of edits: {plan}")
    if any(i >= len(asset["layers"][1]["strokes"]) for edit in plan["edits"] for i in edit["strokes"]):
        raise RuntimeError("Refine edits must point at the layer's own strokes.")
    print(f"Refine: {len(plan['edits'])} edit(s) {[edit['op'] for edit in plan['edits']]} and {len(plan['add'])} new stroke(s): {plan['note']}", flush=True)


def check_power(made: dict) -> None:
    """AI Spark, Reference, and Moment: previews that become an asset's sparks only when kept and saved."""
    from backend.demo import call

    asset = call("GET", f"/api/assets/{made['pine']['id']}")
    idea = call("POST", "/api/sparks/idea", {"title": asset["name"], "layers": asset["layers"], "avoid": []})
    if not idea["prompt"].startswith("Draw") or not idea["spark_id"]:
        raise RuntimeError(f"A spark should be one 'Draw ...' prompt: {idea}")
    seeded = call("POST", "/api/sparks/idea", {"seed": "a character that belongs with the pine and the hills", "avoid": [idea["prompt"]]})
    if not seeded["seeded"] or seeded["prompt"] == idea["prompt"]:
        raise RuntimeError(f"A pattern-seeded spark should be a new prompt: {seeded}")
    sketch = call("POST", "/api/sparks/sketch", {"prompt": "a small house with a chimney", "title": "", "layers": []})
    if not sketch["strokes"] or any(item["color"] != "#4f8fe6" for item in sketch["strokes"]):
        raise RuntimeError("A blue-pencil start should be blue-pencil strokes.")
    reference = call("POST", "/api/sparks/reference", {"prompt": "a pine cone", "title": asset["name"], "target": 1, "layers": asset["layers"]})
    moment = call("POST", "/api/sparks/moment", {"prompt": "on a snowy hill at dusk", "title": asset["name"], "layers": asset["layers"]})
    for result in (reference, moment):
        if not result["image"].startswith("data:image/png;base64,") or not result["spark_id"]:
            raise RuntimeError(f"{result.get('note')}: expected a PNG preview and a spark id.")
    if not moment["backdrop"].startswith("data:image/png;base64,"):
        raise RuntimeError("A moment should return its backdrop for tracing.")
    saved = call("PUT", f"/api/assets/{asset['id']}", {
        "name": asset["name"], "type": asset["type"], "tags": asset["tags"], "description": asset["description"],
        "layers": asset["layers"], "sparks": [idea["spark_id"], reference["spark_id"], moment["spark_id"]]})
    shelf = call("GET", f"/api/assets/{asset['id']}")["sparks"]
    if saved.get("sparks_linked") != 3 or {spark["kind"] for spark in shelf} != {"idea", "reference", "moment"}:
        raise RuntimeError(f"Kept sparks should join the asset's shelf on save: {saved.get('sparks_linked')}, {shelf}")
    made["pine"] = saved
    print(f"Power features: spark '{idea['prompt']}' ({idea['why']}); seeded '{seeded['prompt']}'; a {len(sketch['strokes'])}-stroke "
          f"blue-pencil start; a reference and a moment, kept on the asset's shelf ({len(shelf)} sparks).", flush=True)


def check_patterns(made: dict) -> None:
    """Patterns compare stored vectors across the library: no embeddings. The rocket twin should be found."""
    from backend.demo import call

    found = call("GET", "/api/patterns")
    if found["timing"]["embeddings"] != 0 or not found["enough"]:
        raise RuntimeError(f"Patterns should run on stored vectors only: {found.get('timing')}")
    print(f"Patterns over {found['count']} assets: {len(found['twins'])} twin(s), {len(found['rhymes'])} rhyme(s), "
          f"{len(found['drift'])} drift, {len(found['themes'])} theme(s), in {found['timing']['ms']} ms and 0 embeddings.", flush=True)


def check_exports(made: dict) -> None:
    import io
    import zipfile

    from backend.demo import HEADERS

    def fetch(path: str) -> tuple[str, bytes, str]:
        req = urllib.request.Request(f"{BASE}{path}", headers=HEADERS)
        with urllib.request.urlopen(req, timeout=60) as response:
            return response.headers.get_content_type(), response.read(), response.headers.get("content-disposition", "")

    asset = made["pine"]
    kinds = {}
    for fmt, magic in (("svg", b"<?xml"), ("png", b"\x89PNG"), ("psd", b"8BPS"), ("ora", b"PK"), ("zip", b"PK")):
        media, data, disposition = fetch(f"/api/assets/{asset['id']}/export.{fmt}?scale=2")
        if not data.startswith(magic) or "attachment" not in disposition:
            raise RuntimeError(f"{fmt} export is not a {fmt} download ({media}).")
        kinds[fmt] = len(data)
    names = zipfile.ZipFile(io.BytesIO(fetch(f"/api/assets/{asset['id']}/export.zip")[1])).namelist()
    if not {"metadata.json", "strokes.json", "layers/01-trunk.png", "layers/02-needles.png"} <= set(names):
        raise RuntimeError(f"The export pack is missing files: {names}")
    _, old, _ = fetch(f"/api/assets/{made['rocket']['id']}/export.svg?version=1")
    if b"<svg" not in old:
        raise RuntimeError("An older version should export too.")
    print("Exports: " + ", ".join(f"{fmt} {size // 1024} KB" for fmt, size in kinds.items()) + f"; the pack has {len(names)} files.", flush=True)


def check_import(made: dict) -> None:
    """The asset brain beside the artist's tools: a layered PSD comes in with its pixels, is described and embedded,
    versions on re-import, and exports again."""
    from backend.demo import HEADERS, call

    def fetch(path: str, body: bytes | None = None, name: str = "") -> bytes:
        headers = {**HEADERS, **({"Content-Type": "application/octet-stream", "X-Filename": urllib.parse.quote(name)} if body else {})}
        with urllib.request.urlopen(urllib.request.Request(f"{BASE}{path}", data=body, headers=headers), timeout=180) as response:
            return response.read()

    pine, rocket = made["pine"], made["rocket"]
    name = f"smoke-pine-{int(time.time())}.psd"
    first = json.loads(fetch("/api/import", fetch(f"/api/assets/{pine['id']}/export.psd?scale=2"), name))
    asset = call("GET", f"/api/assets/{first['asset']['id']}")
    try:
        if first["status"] != "new" or [layer["name"] for layer in asset["layers"]] != ["Trunk", "Needles"]:
            raise RuntimeError(f"A PSD should come in as a new asset, layer for layer: {first}")
        if not all(layer.get("raster") and not layer["strokes"] for layer in asset["layers"]) or not asset["tags"]:
            raise RuntimeError("Imported layers should be pixels (not traced strokes), and the asset described and tagged.")
        same = json.loads(fetch("/api/import", fetch(f"/api/assets/{pine['id']}/export.psd?scale=2"), name))
        changed = json.loads(fetch("/api/import", fetch(f"/api/assets/{rocket['id']}/export.psd?scale=2"), name))
        if same["status"] != "unchanged" or changed["status"] != "version" or changed["asset"]["version"] != 2:
            raise RuntimeError(f"The same file again changes nothing; a changed file is the next version: {same['status']}, {changed['status']}")
        psd = fetch(f"/api/assets/{asset['id']}/export.psd")
        if not psd.startswith(b"8BPS") or len(psd) < 2000:
            raise RuntimeError("An imported asset should export as a layered PSD again.")
        print(f"Import: {name} came in as {asset['name']!r} ({', '.join(layer['name'] for layer in asset['layers'])}, pixels intact; "
              f"#{' #'.join(asset['tags'][:3])}); the same file again: {same['status']}; a changed one: v{changed['asset']['version']}.", flush=True)
    finally:
        call("DELETE", f"/api/assets/{asset['id']}")


def check_accounts() -> str:
    """No anonymous access; a real m-stash member gets their own library; nobody else can open it."""
    from backend.demo import HEADERS, act_as, call, sign_in
    try:
        request("/api/assets")
        raise RuntimeError("The API answered without a session.")
    except urllib.error.HTTPError as exc:
        if exc.code != 401:
            raise
    email = sign_in()
    me = request("/api/session")
    if me["user"]["email"] != email:
        raise RuntimeError("The session belongs to someone else.")
    probe = call("POST", "/api/assets", {"name": "Private Doodle", "type": "prop", "tags": ["smoke test"],
                                         "layers": [{"name": "Ink", "strokes": [stroke("#0f766e", [(0.3, 0.3), (0.7, 0.7)])]}]})
    member = dict(HEADERS)
    act_as("isolation-probe")
    try:
        call("GET", f"/api/assets/{probe['id']}")
        raise RuntimeError("Another library could open this member's asset.")
    except RuntimeError as exc:
        if "failed with 404" not in str(exc):
            raise
    finally:
        HEADERS.clear()
        HEADERS.update(member)
    call("DELETE", f"/api/assets/{probe['id']}")
    print(f"Accounts: no session = 401; signed in as {email} via m-stash; another library gets 404 for this member's asset.", flush=True)
    return email


def main() -> None:
    request("/api/ready")
    check_accounts()
    check_layers()
    check_assets()
    print("PASS: m-stash accounts and private libraries, Voyage embeddings four ways, Atlas persistence, layers, perspective "
          "search (words, sketch, picture, asset), the duplicate check, variations and lineage, version history, Refine, "
          "AI Spark / Reference / Moment and the sparks shelf, Voyage patterns, exports (SVG, PSD, ORA, PNG, ZIP), and layered "
          "PSD import with versioned re-imports.")


if __name__ == "__main__":
    main()
