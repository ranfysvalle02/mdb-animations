import base64
import io
from unittest.mock import Mock

import httpx
import pytest
from google.genai.errors import ClientError
from PIL import Image
from pydantic import ValidationError
from pymongo.errors import ServerSelectionTimeoutError

from backend.ai import AIError, AIUnavailable, Sparks, _Idea, _Point, _Stroke, to_canvas_strokes
from backend.library import Library, LibraryError, png_bytes, render_image
from backend.main import MAX_BODY
from backend.models import Asset, IdeaRequest, Layer, MomentRequest, ReferenceRequest

ASSET_ID = "e8de20c1-5ad3-45a6-8ca0-abf2a40e4051"


def box(x0, y0, x1, y1):
    return [{"x": x0, "y": y0}, {"x": x1, "y": y0}, {"x": x1, "y": y1}, {"x": x0, "y": y1}, {"x": x0, "y": y0}]


LAYERED = {
    "name": "Layered robot",
    "description": "",
    "layers": [
        {"name": "Sky", "opacity": 0.5, "strokes": [
            {"color": "#0000ff", "width": 2, "fill": "#0000ff", "points": box(0, 0, 1, 0.5)}]},
        {"name": "Ink", "strokes": [
            {"color": "#ff0000", "width": 20, "points": [{"x": 0.2, "y": 0.8}, {"x": 0.8, "y": 0.8}]},
            {"color": "#000000", "width": 20, "erase": True, "points": [{"x": 0.5, "y": 0.8}]}]},
        {"name": "Notes", "visible": False, "strokes": [
            {"color": "#00ff00", "width": 30, "points": [{"x": 0.1, "y": 0.1}, {"x": 0.9, "y": 0.9}]}]},
    ],
}


def layers(*items):
    return [Layer.model_validate(item) for item in items]


@pytest.mark.parametrize("change", [
    {"name": "   "},
    {"tags": ["<script>"]},
    {"tags": [f"t{i}" for i in range(13)]},
    {"layers": []},
    {"layers": [{"strokes": [{"color": "javascript:alert(1)", "width": 2, "points": [{"x": 0, "y": 0}]}]}]},
    {"layers": [{"strokes": [{"color": "#123456", "width": 2, "points": [{"x": 1.01, "y": 0}]}]}]},
    {"layers": [{"strokes": [{"color": "#123456", "width": 0, "points": [{"x": 0, "y": 0}]}]}]},
    {"layers": [{"name": f"L{i}", "strokes": LAYERED["layers"][1]["strokes"]} for i in range(13)]},
    {"layers": [{"strokes": [{"color": "#000000", "width": 5, "erase": True, "points": [{"x": 0, "y": 0}]}]}]},
    {"layers": [{"visible": False, "strokes": LAYERED["layers"][1]["strokes"]}]},
    {"layers": [{"strokes": [{"color": "#000000", "width": 5, "erase": True, "fill": "#000000", "points": box(0, 0, 0.1, 0.1)}]}]},
    {"layers": [{"name": "  ", "strokes": LAYERED["layers"][1]["strokes"]}]},
    {"layers": [{"strokes": [{"color": "#000000", "width": 1, "points": [{"x": 0, "y": 0}]}] * 501}] * 2},
    {"sparks": ["not-an-id"]},
])
def test_invalid_assets_never_reach_voyage(client, payload, change):
    http, _ = client
    assert http.post("/api/assets", json={**payload, **change}).status_code == 422
    http.assets.save_asset.assert_not_called()


def test_request_limits_and_json_contract(client):
    http, _ = client
    assert http.post("/api/assets", content="{}").status_code == 415
    assert http.post("/api/assets", content="{", headers={"Content-Type": "application/json"}).status_code == 422
    response = http.post("/api/assets", content=b" " * (MAX_BODY + 1), headers={"Content-Type": "application/json"})
    assert response.status_code == 413
    http.assets.save_asset.assert_not_called()


def test_total_point_limit_across_strokes(payload):
    point = {"x": 0.5, "y": 0.5}
    payload["layers"][0]["strokes"] = [{"color": "#123456", "width": 2, "points": [point] * 10001}] * 2
    with pytest.raises(ValidationError, match="20,000"):
        Asset.model_validate(payload)


def test_pen_pressure_and_single_point_are_rendered():
    dot = {"strokes": [{"color": "#ff0000", "width": 10, "points": [{"x": 0.5, "y": 0.5, "pressure": 1}]}]}
    image = Image.open(io.BytesIO(png_bytes(render_image(layers(dot)))))
    assert image.size == (1000, 650)
    assert image.getpixel((500, 325)) == (255, 0, 0)
    assert image.getpixel((505, 325)) == (255, 0, 0)
    assert image.getpixel((0, 0)) == (255, 255, 255)
    dot["strokes"][0]["points"][0]["pressure"] = 0
    light = render_image(layers(dot))
    assert light.getpixel((500, 325)) == (255, 0, 0)
    assert light.getpixel((505, 325)) == (255, 255, 255)


def test_service_failure_is_explicit_and_does_not_expose_secrets(client, payload):
    http, _ = client
    http.assets.save_asset.side_effect = ServerSelectionTimeoutError("secret connection string")
    response = http.post("/api/assets", json=payload)
    assert response.status_code == 503
    assert "secret" not in response.text


def test_not_ready_missing_and_invalid_ids(client):
    http, library = client
    library.ready.return_value = False
    assert http.get("/api/ready").status_code == 503
    http.assets.get_asset.return_value = None
    assert http.get(f"/api/assets/{ASSET_ID}").status_code == 404
    assert http.get("/api/assets/not-a-uuid").status_code == 422
    http.assets.spark_png.return_value = None
    assert http.get(f"/api/sparks/{ASSET_ID}/image").status_code == 404


def test_only_intended_static_files_are_served(client):
    http, _ = client
    assert http.get("/studio").status_code == 200
    assert http.get("/studio.js").headers["content-type"].startswith("text/javascript")
    assert http.get("/js/core.js").headers["content-type"].startswith("text/javascript")
    assert http.get("/js/nonexistent.js").status_code == 404
    assert http.get("/js/..%2Fstudio.js").status_code in (404, 422)
    assert http.get("/.env").status_code == 404
    assert http.get("/backend/main.py").status_code == 404


def test_model_strokes_map_from_crop_to_canvas():
    raw = [_Stroke(color="not-a-color", width=900, points=[_Point(x=0, y=0), _Point(x=1, y=1), _Point(x=2, y=-1)])]
    (stroke,) = to_canvas_strokes(raw, (500, 200, 600, 300), ("#123456", 4))
    assert stroke["color"] == "#123456" and stroke["width"] == 40
    assert stroke["points"][0] == {"x": 0.5, "y": 200 / 650, "pressure": 0.75}
    assert len(stroke["points"]) > 3  # smoothed between sparse model points
    assert all(500 <= p["x"] * 1000 <= 600.001 and 199.999 <= p["y"] * 650 <= 300.001 for p in stroke["points"])


# ---------------------------------------------------------------- AI Spark, Reference, Moment
INK = {"name": "Fox", "strokes": [{"color": "#123b38", "width": 8, "points": box(0.4, 0.3, 0.6, 0.7)}]}


def test_power_features_remember_each_spark_and_return_its_id(client):
    http, _ = client
    http.assets.library_context.return_value = {"names": ["Little Fox"], "tags": ["fox"], "types": {"character": 1}}
    http.ai.idea.return_value = {"prompt": "Draw a fox's mailbag.", "rule": "Only three colors.", "why": "Your fox needs props.", "seeded": True}
    idea = http.post("/api/sparks/idea", json={"seed": "a prop for the fox set", "avoid": ["Draw a fox."]}).json()
    assert idea["spark_id"] == "idea-spark" and idea["prompt"] == "Draw a fox's mailbag."
    request, library = http.ai.idea.call_args.args
    assert request.seed == "a prop for the fox set" and library["names"] == ["Little Fox"]
    assert http.assets.add_spark.call_args.args == ("idea", "Draw a fox's mailbag.")

    picture = "data:image/png;base64," + base64.b64encode(b"png!").decode()
    http.ai.reference.return_value = {"note": "Reference: a left fist", "image": picture, "ink": {"color": "#123b38", "width": 8}}
    reference = http.post("/api/sparks/reference", json={"prompt": "a left fist", "target": 0, "layers": [INK]}).json()
    assert reference["spark_id"] == "reference-spark"
    assert http.assets.add_spark.call_args.kwargs["png"] == b"png!"

    http.ai.moment.return_value = {"note": "Moment: at the beach", "image": picture, "backdrop": picture}
    moment = http.post("/api/sparks/moment", json={"prompt": "at the beach", "layers": [INK]}).json()
    assert moment["spark_id"] == "moment-spark" and moment["backdrop"] == picture


@pytest.mark.parametrize("path, body", [
    ("reference", {"prompt": "a left fist", "target": 3, "layers": [INK]}),  # no such layer
    ("reference", {"prompt": "a left fist", "target": 0, "layers": [{"name": "Empty", "strokes": []}, INK]}),  # nothing to match
    ("moment", {"prompt": "at the beach", "layers": [{"name": "Empty", "strokes": []}]}),  # nothing to put in a moment
    ("moment", {"prompt": "x", "layers": [INK]}),
    ("idea", {"avoid": ["x" * 201]}),
])
def test_power_features_validate_before_any_ai_call(client, path, body):
    http, _ = client
    assert http.post(f"/api/sparks/{path}", json=body).status_code == 422
    for kind in ("idea", "reference", "moment"):
        getattr(http.ai, kind).assert_not_called()


def test_a_spark_is_one_draw_prompt_with_a_rule():
    sparks = Sparks.__new__(Sparks)
    sparks._json = Mock(return_value=_Idea(prompt="  a snail   courier racing the rain ", rule="", why=" Your set needs a hero. "))
    idea = sparks.idea(IdeaRequest(layers=[INK], avoid=["Draw a snail."]), {"names": ["Snail"], "tags": ["snail"]})
    assert idea["prompt"] == "Draw a snail courier racing the rain." and idea["rule"] and idea["why"] == "Your set needs a hero."
    asked = sparks._json.call_args.args[0]
    assert not isinstance(asked[0], str) and "Draw a snail." in asked[-1] and "Snail" in asked[-1]  # canvas, library, no repeats
    sparks._json.return_value = _Idea(prompt="ok", rule="", why="")
    with pytest.raises(AIError):
        sparks.idea(IdeaRequest(), {})


def test_a_reference_shows_the_layer_close_up_and_reports_its_ink():
    sparks = Sparks.__new__(Sparks)
    sparks._picture = Mock(return_value=Image.new("RGB", (1024, 1024), "white"))
    result = sparks.reference(ReferenceRequest(prompt="a left fist", target=0, layers=[INK, {"name": "Sky", "strokes": []}]))
    images = [part for part in sparks._picture.call_args.args[0] if not isinstance(part, str)]
    assert len(images) == 2 and "a left fist" in sparks._picture.call_args.args[0][-1]
    assert result["ink"] == {"color": "#123b38", "width": 8}
    assert Image.open(io.BytesIO(base64.b64decode(result["image"].split(",")[1]))).size == (768, 768)


def test_a_moment_keeps_the_artists_pixels_and_traces_only_the_backdrop():
    sparks = Sparks.__new__(Sparks)
    sparks._picture = Mock(return_value=Image.new("RGB", (1248, 832), (0, 0, 200)))  # Gemini: an all-blue scene
    result = sparks.moment(MomentRequest(prompt="under the sea", layers=[INK]))
    assert sparks._picture.call_args.kwargs["aspect"] == "3:2"
    picture, backdrop = (Image.open(io.BytesIO(base64.b64decode(result[key].split(",")[1]))).convert("RGB") for key in ("image", "backdrop"))
    assert picture.size == backdrop.size == (1000, 650)
    assert picture.getpixel((400, 325)) == (0x12, 0x3b, 0x38)  # the artist's own line, exactly
    assert picture.getpixel((500, 325)) == backdrop.getpixel((500, 325)) == (255, 255, 255)  # inside the drawing: paper
    assert picture.getpixel((50, 50)) == backdrop.getpixel((50, 50)) == (0, 0, 200)  # around it: the scene
    assert backdrop.getpixel((400, 325)) == (255, 255, 255)  # the backdrop never contains the drawing


def test_gemini_transport_errors_become_unavailable(client):
    ai = Sparks.__new__(Sparks)
    ai.client = Mock()
    ai.client.models.generate_content.side_effect = httpx.ReadTimeout("timed out")
    with pytest.raises(AIUnavailable):
        ai._generate(model="m", contents=[])

    http, _ = client
    http.ai.moment.side_effect = AIUnavailable("Gemini is unreachable right now.")
    response = http.post("/api/sparks/moment", json={"prompt": "at the beach", "layers": [INK]})
    assert response.status_code == 503 and "unreachable" in response.json()["detail"]
    http.ai.moment.side_effect = ClientError(429, {"error": {"code": 429, "message": "quota key=secret", "status": "RESOURCE_EXHAUSTED"}})
    response = http.post("/api/sparks/moment", json={"prompt": "at the beach", "layers": [INK]})
    assert response.status_code == 429 and "secret" not in response.text
    http.ai.moment.side_effect = AIError("Gemini returned no picture.")
    assert http.post("/api/sparks/moment", json={"prompt": "at the beach", "layers": [INK]}).status_code == 502


def test_layers_composite_like_the_browser():
    image = render_image(layers(*LAYERED["layers"]))
    assert all(abs(a - b) <= 1 for a, b in zip(image.getpixel((100, 100)), (128, 128, 255)))  # 50% sky fill
    assert image.getpixel((300, 520)) == (255, 0, 0)  # red ink
    assert image.getpixel((500, 520)) == (255, 255, 255)  # erased through its own layer to the paper
    assert image.getpixel((900, 585)) == (255, 255, 255)  # hidden layer is not rendered


def test_eraser_only_cuts_its_own_layer():
    image = render_image(layers(
        {"name": "Under", "strokes": [{"color": "#0000ff", "width": 2, "fill": "#0000ff", "points": box(0.4, 0.4, 0.6, 0.6)}]},
        {"name": "Over", "strokes": [
            {"color": "#ff0000", "width": 30, "points": [{"x": 0.3, "y": 0.5}, {"x": 0.7, "y": 0.5}]},
            {"color": "#000000", "width": 30, "erase": True, "points": [{"x": 0.5, "y": 0.5}]}]},
    ))
    assert image.getpixel((500, 325)) == (0, 0, 255)  # the lower layer shows through the erased hole
    assert image.getpixel((350, 325)) == (255, 0, 0)


def test_sketch_maps_whole_canvas_in_blue_pencil():
    from backend.ai import BLUE_PENCIL, MAX_SKETCH_STROKES, to_canvas_strokes
    raw = [_Stroke(color="#ff0000", width=3, points=[_Point(x=0, y=0), _Point(x=1, y=1)])] * (MAX_SKETCH_STROKES + 5)
    strokes = to_canvas_strokes(raw, (0, 0, 1000, 650), (BLUE_PENCIL, 3), max_strokes=MAX_SKETCH_STROKES, color=BLUE_PENCIL)
    assert len(strokes) == MAX_SKETCH_STROKES and {s["color"] for s in strokes} == {BLUE_PENCIL}
    assert strokes[0]["points"][0] == {"x": 0.0, "y": 0.0, "pressure": 0.75} and strokes[0]["points"][-1]["x"] == 1.0


def test_variations_keep_artist_strokes_verbatim_and_mark_new_ones_as_ai():
    from backend.ai import _VarStroke, _Variation, apply_variation
    from backend.models import Stroke
    original = Stroke(color="#dc2626", width=6, points=[{"x": 0.1, "y": 0.2, "pressure": 0.31}, {"x": 0.3, "y": 0.4}])
    changed = Stroke(color="#dc2626", width=6, points=[{"x": 0.5, "y": 0.5}])
    eraser = Stroke(color="#ffffff", width=9, erase=True, points=[{"x": 0.2, "y": 0.3}])
    result = _Variation(note="added a spear", keep=[0, 0, 7, -1], strokes=[
        _VarStroke(color="#ffaa00", width=4, fill="", points=[_Point(x=100, y=65), _Point(x=2000, y=-5)]),
        _VarStroke(color="nope", width=float("nan"), fill="#00ff00", points=[]),  # dropped: no points
    ])
    out, kept, added = apply_variation([original, changed, eraser], result)
    assert out[0] == original.model_dump()  # byte-for-byte the artist's stroke, pressure included
    assert out[1]["erase"] is True and "ai" not in out[0]  # erasers always survive; hand strokes carry no flag
    assert out[2]["ai"] is True and out[2]["points"][1] == {"x": 1.0, "y": 0.0, "pressure": 0.75}
    assert (kept, added, len(out)) == (1, 1, 3)  # the changed stroke was left out (the model redraws it)


def test_encode_strokes_simplifies_to_a_budget_and_skips_erasers():
    from backend.ai import VARIATION_SOURCE_POINTS, encode_strokes
    from backend.models import Stroke
    line = Stroke(color="#000000", width=4, points=[{"x": i / 4000, "y": 0.5, "pressure": 0.75} for i in range(4000)])
    wiggle = Stroke(color="#112233", width=4, fill="#445566",
                    points=[{"x": i / 3000, "y": 0.5 + 0.2 * ((i // 40) % 2)} for i in range(3000)])
    eraser = Stroke(color="#ffffff", width=9, erase=True, points=[{"x": 0.2, "y": 0.3}])
    text = encode_strokes([line, eraser, wiggle])
    lines = text.splitlines()
    assert lines[0] == "S0 color #000000 width 4.0 points 0,325 1000,325"  # a straight line needs two points
    assert lines[1].startswith("S2 color #112233 width 3.0 fill #445566 points") and len(lines) == 2
    assert sum(len(line.split(" points ")[1].split()) for line in lines) <= VARIATION_SOURCE_POINTS


def test_refine_is_a_plan_of_edits_on_the_artists_strokes_never_a_redraw():
    from backend.ai import AIError, _Edit, _RefinePlan, _VarStroke
    from backend.models import RefineRequest
    ink = {"name": "Ink", "asset": {"asset_id": "0b6b6a4e-3f0a-4c55-9e43-7f0f3f1a2b3c", "version": 1}, "strokes": [
        {"color": "#123b38", "width": 6, "points": [{"x": 0.1, "y": 0.1}, {"x": 0.2, "y": 0.2}, {"x": 0.15, "y": 0.3}]},
        {"color": "#123b38", "width": 6, "points": [{"x": 0.3, "y": 0.3}, {"x": 0.4, "y": 0.3}]},
        {"color": "#ffffff", "width": 9, "erase": True, "points": [{"x": 0.2, "y": 0.2}]}]}
    request = RefineRequest.model_validate({"prompt": "rounder head, bigger ears", "target": 0, "layers": [ink]})  # a placed asset is fine
    edit = lambda op, strokes, scale=1, rotate=0, dx=0, dy=0: _Edit(op=op, strokes=strokes, scale=scale, rotate=rotate, dx=dx, dy=dy)  # noqa: E731
    sparks = Sparks.__new__(Sparks)
    sparks._json = Mock(return_value=_RefinePlan(note="rounder", edits=[
        edit("circle", [0, 0, 2, 9]), edit("melt", [1]), edit("transform", [1], scale=9, rotate=-200, dx=float("nan")),
        edit("transform", [0], scale=1.0), edit("smooth", [])],
        add=[_VarStroke(color="#ff0000", width=3, fill="", points=[_Point(x=500, y=300), _Point(x=520, y=310)])]))
    result = sparks.refine(request)
    assert result["edits"] == [  # the eraser, unknown ops, empty and no-op edits are dropped; numbers are clamped
        {"op": "circle", "strokes": [0], "scale": 1.0, "rotate": 0.0, "dx": 0.0, "dy": 0.0},
        {"op": "transform", "strokes": [1], "scale": 2.0, "rotate": -60.0, "dx": 0.0, "dy": 0.0}]
    assert len(result["add"]) == 1 and result["add"][0]["ai"] is True and result["source_strokes"] == 2
    sparks._json.return_value = _RefinePlan(note="gone", edits=[edit("delete", [0, 1])], add=[])
    with pytest.raises(AIError, match="Nothing to change"):  # deleting most of the drawing is never a cleanup
        sparks.refine(request)
    with pytest.raises(ValidationError, match="no strokes"):
        RefineRequest.model_validate({"prompt": "add a smile", "target": 0, "layers": [{**ink, "strokes": ink["strokes"][2:]}, ink]})


def test_a_connection_string_in_mongodb_db_fails_fast_with_a_clear_message(monkeypatch):
    monkeypatch.setenv("MONGODB_URI", "mongodb://localhost:1/?serverSelectionTimeoutMS=1")
    monkeypatch.setenv("VOYAGE_API_KEY", "test")
    monkeypatch.setenv("MONGODB_DB", "mongodb+srv://user:pass@cluster0.example.net/")
    with pytest.raises(LibraryError, match="Put the connection string in MONGODB_URI"):
        Library()


def test_describe_names_describes_and_tags_in_one_call_and_cleans_them(client):
    from backend.ai import _Described
    from backend.models import TagRequest
    sparks = Sparks.__new__(Sparks)
    sparks._json = Mock(return_value=_Described(name=" Little <b>Fox</b> Doodle!! ", kind=" Character", description="  An orange fox\n  sits. ",
                                                tags=["Fox", "fox", "<x>", "orange fox"]))
    result = sparks.describe(TagRequest(layers=LAYERED["layers"]))
    assert result == {"name": "Little Fox", "type": "character", "description": "An orange fox sits.", "tags": ["fox", "orange fox"]}
    sparks._json.return_value = _Described(name="Fox", kind="a vibe", description="d", tags=["fox"])
    assert sparks.describe(TagRequest(layers=LAYERED["layers"]))["type"] == "prop"  # anything else falls back to a prop

    http, _ = client
    assert http.post("/api/describe", json={"layers": LAYERED["layers"]}).json()["name"] == "Robot Face"


def test_photo_sketch_produces_transparent_bw_pencil_layer(client):
    import base64
    from PIL import Image, ImageDraw
    from backend.ingest import pencil_sketch, white_paper_to_alpha

    img = Image.new("RGB", (120, 80), "white")
    ImageDraw.Draw(img).rectangle((20, 15, 100, 65), fill=(40, 120, 220), outline=(15, 20, 30), width=4)
    sketched = pencil_sketch(img, strength=1.1)
    assert sketched.mode == "RGBA" and sketched.size == (120, 80)
    assert sketched.getpixel((5, 5))[3] == 0  # white paper turns transparent
    assert sketched.getpixel((20, 15))[3] > 50  # edges stay crisp graphite

    cleaned = white_paper_to_alpha(img)
    assert cleaned.getpixel((5, 5))[3] == 0 and cleaned.getpixel((20, 15))[3] > 150

    http, _ = client
    http.assets.put_raster.return_value = "a" * 64
    data_url = "data:image/png;base64," + base64.b64encode(png_bytes(img)).decode("ascii")
    res = http.post("/api/sketch/photo", json={"image": data_url, "name": "studio-pose.jpg", "mode": "filter", "strength": 1.0})
    assert res.status_code == 200
    body = res.json()
    assert body["mode"] == "filter"
    assert body["layer"]["name"].startswith("Pencil")
    assert body["layer"]["raster"]["id"] == "a" * 64
    assert body["layer"]["opacity"] == pytest.approx(0.72)

    http.ai.photo_sketch.return_value = Image.new("RGB", (120, 80), "white")
    res_ai = http.post("/api/sketch/photo", json={"image": data_url, "name": "pose", "mode": "ai"})
    assert res_ai.status_code == 200 and res_ai.json()["mode"] == "ai"
    http.ai.photo_sketch.assert_called_once()

    up = http.post("/api/rasters", json={"image": data_url})
    assert up.status_code == 201 and up.json()["id"] == "a" * 64


def test_refine_semantic_steps_replacement_deletes_and_corner_smoothing():
    from backend.ai import _Edit, _RefinePlan, _RefineStep, _VarStroke, smooth_refine_points
    from backend.models import RefineRequest

    # Sharp cat-ear V-tip (350,240 -> 375,130 -> 405,235) stays crisp while a gentle 3-pt curve smooths out
    ear_pts = smooth_refine_points([(350.0, 240.0), (375.0, 130.0), (405.0, 235.0)], closed=False, taper=False)
    assert any(abs(p["x"] * 1000 - 375.0) < 0.5 and abs(p["y"] * 650 - 130.0) < 0.5 for p in ear_pts)
    whisker_pts = smooth_refine_points([(320.0, 310.0), (260.0, 305.0), (200.0, 315.0)], closed=False, taper=True)
    assert len(whisker_pts) > 5
    assert whisker_pts[0]["pressure"] < 0.4 and whisker_pts[-1]["pressure"] < 0.4  # tapered tips
    assert whisker_pts[len(whisker_pts) // 2]["pressure"] > 0.7  # full mid-stroke pressure

    doodle = {
        "name": "Bear-ish",
        "strokes": [
            {"color": "#1c1917", "width": 5, "points": box(0.35, 0.25, 0.65, 0.65)},  # S0 head
            {"color": "#1c1917", "width": 5, "points": box(0.34, 0.18, 0.41, 0.26)},  # S1 round left ear
            {"color": "#1c1917", "width": 5, "points": box(0.59, 0.18, 0.66, 0.26)},  # S2 round right ear
            {"color": "#1c1917", "width": 4, "points": [{"x": 0.45, "y": 0.52}, {"x": 0.55, "y": 0.52}]},  # S3 flat mouth
        ],
    }
    req = RefineRequest.model_validate({"prompt": "make it more catlike", "target": 0, "layers": [doodle]})
    sparks = Sparks.__new__(Sparks)
    sparks._json = Mock(return_value=_RefinePlan(
        note="Pointed cat ears, tapered whiskers, and a wider feline face.",
        steps=[
            _RefineStep(
                label="Widen head & restyle outline",
                edits=[
                    _Edit(op="transform", strokes=[0], sx=1.14, sy=0.92),
                    _Edit(op="restyle", strokes=[0], color="#292524", fill="#fef3c7", width=6.0),
                ],
            ),
            _RefineStep(
                label="Replace round ears & mouth with pointed cat ears & omega mouth",
                edits=[_Edit(op="delete", strokes=[1, 2, 3])],  # 3 of 4 strokes deleted, allowed because add replaces them!
                add=[
                    _VarStroke(points=[_Point(x=360, y=250), _Point(x=340, y=135), _Point(x=420, y=235)]),
                    _VarStroke(points=[_Point(x=580, y=235), _Point(x=660, y=135), _Point(x=640, y=250)]),
                    _VarStroke(taper=True, points=[_Point(x=340, y=420), _Point(x=250, y=410), _Point(x=180, y=418)]),
                ],
            ),
        ],
    ))
    result = sparks.refine(req)
    # Dual-image grounding (clean full canvas + zoomed coordinate-grid stroke map) + medium thinking
    call_contents = sparks._json.call_args.args[0]
    sent_images = [p for p in call_contents if not isinstance(p, str)]
    assert len(sent_images) == 2
    assert sparks._json.call_args.kwargs.get("thinking") == "medium"

    assert result["mode"] == "strokes"
    assert len(result["steps"]) == 2
    assert any(e["op"] == "delete" and e["strokes"] == [1, 2, 3] for e in result["edits"])
    tx = next(e for e in result["edits"] if e["op"] == "transform")
    assert tx["sx"] == 1.14 and tx["sy"] == 0.92
    rs = next(e for e in result["edits"] if e["op"] == "restyle")
    assert rs["color"] == "#292524" and rs["fill"] == "#fef3c7" and rs["width"] == 6.0
    # Default ink color inherited from artist (#1c1917) when _VarStroke leaves color blank
    assert len(result["add"]) == 3 and all(s["color"] == "#1c1917" and s["ai"] is True for s in result["add"])


def test_refine_never_leaves_double_parts_replaces_trims_and_erases_ghosts():
    from backend.ai import _Edit, _Feature, _RefinePlan, _RefineStep, _VarStroke, clean_refine_edits
    from backend.models import RefineRequest

    px = lambda *xy: [{"x": x / 1000, "y": y / 650} for x, y in zip(xy[::2], xy[1::2])]  # noqa: E731
    doodle = {"name": "Kitty", "strokes": [
        {"color": "#1c1917", "width": 5, "points": box(0.35, 0.3, 0.65, 0.7)},       # S0 head
        {"color": "#1c1917", "width": 5, "points": px(360, 195, 380, 120, 420, 195)},  # S1 left ear
        {"color": "#1c1917", "width": 5, "points": px(580, 195, 620, 120, 640, 195)},  # S2 right ear
        {"color": "#1c1917", "width": 4, "points": px(470, 380, 530, 380)},            # S3 flat mouth
    ]}
    req = RefineRequest.model_validate({"prompt": "more cat", "target": 0, "layers": [doodle]})
    sparks = Sparks.__new__(Sparks)
    sparks._json = Mock(return_value=_RefinePlan(
        intent="Pointier cat ears and a little cat mouth.",
        features=[_Feature(name="left ear", strokes=[1]), _Feature(name="right ear", strokes=[2])],
        note="Cat ears and mouth.",
        steps=[
            # The 'double ears' failure: old ears smoothed and kept while new ears are drawn right over them.
            _RefineStep(label="Pointy ears", edits=[_Edit(op="smooth", strokes=[1, 2])], add=[
                _VarStroke(points=[_Point(x=362, y=198), _Point(x=378, y=108), _Point(x=424, y=198)]),
                _VarStroke(points=[_Point(x=576, y=198), _Point(x=622, y=108), _Point(x=638, y=198)]),
            ]),
            _RefineStep(label="Cat mouth", replaces=[3, 99], add=[
                _VarStroke(points=[_Point(x=470, y=380), _Point(x=500, y=395), _Point(x=530, y=380)]),
            ]),
            _RefineStep(label="Tidy head", replaces=[0], edits=[_Edit(op="smooth", strokes=[0])]),
        ],
    ))
    result = sparks.refine(req)
    prompt = next(p for p in sparks._json.call_args.args[0] if isinstance(p, str) and "GOLDEN RULE" in p)
    assert "75%(" in prompt  # trim fractions are readable off each stroke's length marks

    assert result["intent"] == "Pointier cat ears and a little cat mouth."
    ears, mouth, head = result["steps"]
    # The leftover old ears are erased with the step that redraws them, flagged so the artist can keep them.
    assert {"op": "delete", "strokes": [1, 2], "auto": True, "scale": 1.0, "rotate": 0.0, "dx": 0.0, "dy": 0.0} in ears["edits"]
    assert any(e["op"] == "delete" and e["strokes"] == [3] and not e.get("auto") for e in mouth["edits"])
    # A step with no new strokes can't erase a part via `replaces`, and the head the new ears sit on is no ghost.
    assert [e["op"] for e in head["edits"]] == ["smooth"]
    assert not any(0 in e["strokes"] for e in result["edits"] if e["op"] == "delete")

    trims = clean_refine_edits([_Edit(op="trim", strokes=[0], start=0.3, end=0.1), _Edit(op="trim", strokes=[0], end=0.995),
                                _Edit(op="trim", strokes=[0], start=0.5, end=0.51)], {0})
    assert [(e["op"], e.get("start"), e.get("end")) for e in trims] == [("trim", 0.1, 0.3), ("delete", None, None)]

def test_refine_sculpt_extracts_paper_cutout_keeping_interior_whites(client):
    from PIL import ImageDraw
    from backend.ingest import paper_to_rgba
    from backend.models import RefineRequest

    # Draw a closed dark ring filled with pure white (like a white eyeball on white paper)
    pic = Image.new("RGB", (200, 140), (255, 255, 255))
    draw = ImageDraw.Draw(pic)
    draw.ellipse((60, 30, 140, 110), fill=(255, 255, 255), outline=(20, 20, 25), width=6)
    cutout = paper_to_rgba(pic)
    assert cutout.getpixel((5, 5))[3] == 0  # exterior paper is transparent
    assert cutout.getpixel((100, 70)) == (255, 255, 255, 255)  # enclosed interior white stays opaque!
    assert cutout.getpixel((60, 70))[3] > 200  # dark ink ring is opaque

    # Sculpt mode works even on raster-only layers (no vector strokes required)
    raster_id = "b" * 64
    raster_layer = {"name": "Imported Sketch", "strokes": [], "raster": {"id": raster_id, "x": 0, "y": 0, "w": 1, "h": 1}}
    req = RefineRequest.model_validate({"prompt": "make it more catlike", "mode": "sculpt", "target": 0, "layers": [raster_layer]})

    from backend.library import RASTERS
    sculpted_raw = Image.new("RGB", (1248, 832), (255, 255, 255))
    ImageDraw.Draw(sculpted_raw).polygon([(450, 380), (420, 210), (530, 320)], outline=(25, 25, 30), width=6)
    sparks = Sparks.__new__(Sparks)
    sparks._picture = Mock(return_value=sculpted_raw)
    token = RASTERS.set(lambda rid: cutout if rid == raster_id else None)
    try:
        res = sparks.refine(req)
    finally:
        RASTERS.reset(token)
    assert res["mode"] == "sculpt"
    out_rgba = Image.open(io.BytesIO(base64.b64decode(res["image"].split(",")[1])))
    assert out_rgba.size == (1000, 650) and out_rgba.mode == "RGBA"
    assert out_rgba.getpixel((5, 5))[3] == 0  # transparent layer cutout

    http, _ = client
    http.ai.refine.return_value = res
    api_res = http.post("/api/sparks/refine", json={"prompt": "make it more catlike", "mode": "sculpt", "target": 0, "layers": [INK]})
    assert api_res.status_code == 200 and api_res.json()["mode"] == "sculpt"

