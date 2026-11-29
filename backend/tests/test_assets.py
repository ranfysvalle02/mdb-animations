import base64
import io
import json
import zipfile
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

import numpy as np
import pytest
from PIL import Image
from pydantic import ValidationError

from backend import patterns
from backend.assets import EMBED, VIEWS, AssetError, Assets, blend, meaning, within_spread
from backend.export import export, packbits, pressure_runs
from backend.library import render_sheet
from backend.models import Asset, AssetSearch, Layer, Stroke

ASSET_ID = "11111111-2222-4333-8444-555555555555"
OTHER_ID = "22222222-2222-4333-8444-555555555555"


def ink(x0, y0, x1, y1, color="#ff0000", **extra):
    return {"color": color, "width": 8, "points": [{"x": x0, "y": y0}, {"x": x1, "y": y1}], **extra}


def offline_assets():
    assets = Assets.__new__(Assets)
    assets.owner = "tester"
    assets.asset_min_score = 0.75
    assets.assets, assets.versions, assets.sparks, assets.rasters, assets.library = Mock(), Mock(), Mock(), Mock(), Mock()
    assets.assets.mongo.distinct.return_value = assets.versions.distinct.return_value = []
    assets.assets.add.side_effect = lambda records, retries: SimpleNamespace(added=len(records), failed=0, skipped=0)
    assets.assets.mongo.find_one.return_value = None
    return assets


def row(id_, score, **extra):
    return {"id": id_, "name": id_, "type": "prop", "version": 1, "updated_at": "t", "score": score, **extra}


# ---------------------------------------------------------------- sparks: the AI help behind an asset
def test_kept_sparks_join_the_asset_shelf_on_save_and_stop_expiring():
    assets = offline_assets()
    assets.sparks.update_many.return_value = SimpleNamespace(modified_count=2)
    assets.sparks.find.return_value.sort.return_value.limit.return_value = [
        {"id": OTHER_ID, "kind": "moment", "prompt": "at the beach", "created_at": "t", "version": 1, "png": "i"}]
    saved = assets.save_asset(Asset.model_validate({
        "name": "Fox", "layers": [{"strokes": [ink(0, 0, 1, 1)]}], "sparks": [ASSET_ID, OTHER_ID, ASSET_ID]}))
    where, change = assets.sparks.update_many.call_args.args
    assert where["owner"] == "tester" and where["id"] == {"$in": [ASSET_ID, OTHER_ID]}
    assert {"asset_id": {"$exists": False}} in where["$or"]  # a spark on another asset's shelf stays there
    assert change == {"$set": {"asset_id": saved["id"], "version": 1}, "$unset": {"expires_at": ""}}
    assert saved["sparks_linked"] == 2 and assets.assets.add.call_args.args[0][0]["sparks"] == []
    # One native shape: the shelf's words live on the asset document, read with it; the pictures stay out of it.
    where, change = assets.assets.mongo.update_one.call_args.args
    (shelved,) = change["$set"]["sparks"]
    assert where == {"id": saved["id"], "owner": "tester"} and shelved["image_url"] == f"/api/sparks/{OTHER_ID}/image"
    assert "png" not in shelved and "asset_id" not in shelved
    assert "$substrCP" in str(assets.sparks.find.call_args.args[1]["png"])
    assets.sparks.reset_mock()
    assets.save_asset(Asset.model_validate({"name": "Fox", "layers": [{"strokes": [ink(0, 0, 1, 1)]}]}))
    assets.sparks.update_many.assert_not_called()


def test_a_new_spark_expires_unless_kept_and_deleting_an_asset_clears_its_shelf():
    assets = offline_assets()
    spark = assets.add_spark("moment", "at the beach", note="Moment: at the beach", png=b"png!")
    record = assets.sparks.insert_one.call_args.args[0]
    assert record["owner"] == "tester" and record["expires_at"] and base64.b64decode(record["png"]) == b"png!"
    assert spark["image_url"] == f"/api/sparks/{record['id']}/image" and "png" not in spark
    assets.assets.mongo.delete_one.return_value = SimpleNamespace(deleted_count=1)
    assets.delete_asset(ASSET_ID)
    assets.sparks.delete_many.assert_called_once_with({"asset_id": ASSET_ID, "owner": "tester"})
    assets.sparks.find_one_and_delete.return_value = {"asset_id": ASSET_ID}
    assets.delete_spark(record["id"])
    assets.assets.mongo.update_one.assert_called_with({"id": ASSET_ID, "owner": "tester"}, {"$pull": {"sparks": {"id": record["id"]}}})


def test_ideas_are_adopted_as_assets_and_unowned_ones_keep_the_old_collection():
    assets = offline_assets()
    assets.scoped = lambda owner: assets
    assets.assets.mongo.count_documents.return_value = 0
    ideas = Mock()
    ideas.find.return_value = [
        {"id": ASSET_ID, "owner": "tester", "title": "Rocket idea", "description": "a quick one", "tags": ["rocket"],
         "strokes": [ink(0.1, 0.1, 0.9, 0.9)], "created_at": "2026-01-01T00:00:00+00:00"},
        {"id": OTHER_ID, "title": "No owner", "strokes": [ink(0, 0, 1, 1)]}]
    assert assets.adopt_ideas(ideas) == (1, 1)
    (record,) = assets.assets.add.call_args.args[0]
    assert (record["id"], record["name"], record["type"], record["version"]) == (ASSET_ID, "Rocket idea", "other", 1)
    assert record["layers"][0]["name"] == "Layer 1" and record["created_at"] == record["updated_at"] == "2026-01-01T00:00:00+00:00"


# ---------------------------------------------------------------- patterns: Voyage across the library
def test_patterns_compare_views_to_find_twins_rhymes_drift_themes_and_loners():
    rng = np.random.default_rng(7)
    base = lambda: rng.normal(size=32)  # noqa: E731
    look, mean = [base() for _ in range(10)], [base() for _ in range(10)]
    look[1], mean[1] = look[0] + 0.01, mean[0] + 0.01  # 0, 1: the same drawing twice
    look[3] = look[2] + 0.6 * base()  # 2, 3: shaped alike (not twins), about different things
    mean[5] = mean[4] + 0.6 * base()  # 4, 5: one idea, drawn two ways
    records = [{"card": {"id": str(i), "name": f"A{i}"}, "type": "character" if i < 6 else "prop", "tags": ["beach"] if i < 6 else [],
                "vectors": {"whole": list(look[i] + mean[i]), "look": list(look[i]), "meaning": list(mean[i])}} for i in range(10)]
    found = patterns.find(records)
    ids = lambda pairs: {frozenset((p["a"]["id"], p["b"]["id"])) for p in pairs}  # noqa: E731
    assert ids(found["twins"]) == {frozenset("01")}
    assert frozenset("23") in ids(found["rhymes"]) and frozenset("45") in ids(found["drift"])
    assert not ids(found["rhymes"]) & ids(found["drift"])
    assert all(theme["size"] >= 3 and set(theme["missing"]) <= {"character", "prop", "environment"} for theme in found["themes"])
    assert all("seed" in theme for theme in found["themes"])
    assert patterns.find(records[:3]) == {"count": 3, "enough": False, "need": patterns.MIN_ASSETS}


def test_patterns_endpoint_reads_stored_vectors_only(client):
    http, _ = client
    http.assets.patterns.return_value = {"count": 0, "enough": False, "timing": {"embeddings": 0}}
    assert http.get("/api/patterns").json()["timing"]["embeddings"] == 0


# ---------------------------------------------------------------- saving, lineage, art math
def test_assets_cannot_nest_placed_assets():
    placed = {"strokes": [ink(0, 0, 1, 1)], "asset": {"asset_id": ASSET_ID, "version": 1}}
    with pytest.raises(ValidationError, match="flatten"):
        Asset.model_validate({"name": "Rig", "layers": [placed]})


def test_history_appends_artist_and_studio_events_to_the_stored_trail():
    assets = offline_assets()
    assets.assets.mongo.find_one.return_value = {
        "id": ASSET_ID, "name": "Red Rocket", "version": 1, "created_at": "t",
        "history": [{"at": "t0", "by": "studio", "action": "Saved", "detail": "v1"}]}
    assets.save_asset(Asset.model_validate({
        "name": "Red Rocket", "layers": [{"strokes": [ink(0, 0, 1, 1)]}],
        "history": [{"at": "2026-11-24T00:00:00Z", "by": "ai", "action": "Refine", "detail": "accepted: rounder window"}]}), ASSET_ID)
    trail = assets.assets.add.call_args.args[0][0]["history"]
    assert [(e["by"], e["action"], e["detail"]) for e in trail] == [
        ("studio", "Saved", "v1"), ("ai", "Refine", "accepted: rounder window"), ("studio", "Saved", "v2")]


def test_variations_record_their_parent_and_show_up_as_family():
    assets = offline_assets()
    parent = {"id": ASSET_ID, "name": "Red Rocket", "type": "prop", "version": 2, "updated_at": "t", "created_at": "t"}
    assets.assets.mongo.find_one.side_effect = lambda query, projection=None: parent if query["id"] == ASSET_ID else None
    variant = {"name": "Laser Rocket", "layers": [{"strokes": [ink(0, 0, 1, 1)]}],
               "origin": {"asset_id": ASSET_ID, "version": 2, "brief": "twin lasers", "kept": 5, "added": 4}}
    assets.save_asset(Asset.model_validate(variant))
    record = assets.assets.add.call_args.args[0][0]
    assert record["origin"]["name"] == "Red Rocket" and record["history"][0]["by"] == "ai"
    assert "kept 5 of the artist's strokes, added 4" in record["history"][0]["detail"]

    with pytest.raises(AssetError, match="no version 3"):
        assets.save_asset(Asset.model_validate({**variant, "origin": {**variant["origin"], "version": 3}}))
    assets.assets.mongo.find_one.side_effect = lambda query, projection=None: None
    with pytest.raises(AssetError, match="no longer exists"):
        assets.save_asset(Asset.model_validate(variant))

    assets.assets.mongo.find_one.side_effect = lambda query, projection=None: parent
    assets.assets.mongo.find = Mock()
    assets.assets.mongo.find.return_value.sort.return_value.limit.return_value = [{**record, "id": OTHER_ID}]
    family = assets.family({**record, "id": "33333333-2222-4333-8444-555555555555"})
    assert family["parent"]["name"] == "Red Rocket" and family["parent"]["brief"] == "twin lasers"
    assert [v["id"] for v in family["siblings"]] == [OTHER_ID]  # other variations of the parent
    assert assets.assets.mongo.find.call_args_list[-1].args[0] == {
        "origin.asset_id": ASSET_ID, "id": {"$ne": "33333333-2222-4333-8444-555555555555"}, "owner": "tester"}


def test_variation_endpoints(client):
    http, _ = client
    http.assets.get_asset.return_value = {"id": ASSET_ID, "name": "Red Rocket"}
    http.ai.plan_variations.return_value = [{"name": "A", "brief": "b"}]
    assert http.post(f"/api/assets/{ASSET_ID}/variations/plan", json={"goal": "a battle", "count": 9}).json() == {
        "items": [{"name": "A", "brief": "b"}]}
    assert http.post(f"/api/assets/{ASSET_ID}/variations/plan", json={"goal": "a battle", "count": 10}).status_code == 422
    http.ai.variation.return_value = {"strokes": [], "kept": 1}
    assert http.post(f"/api/assets/{ASSET_ID}/variations", json={"brief": "with a shield"}).json()["kept"] == 1
    http.assets.get_asset.return_value = None
    assert http.post(f"/api/assets/{ASSET_ID}/variations", json={"brief": "with a shield"}).status_code == 404


def test_blank_metadata_is_written_by_ai_and_artist_words_are_kept(client):
    http, _ = client
    http.assets.save_asset.side_effect = lambda asset, asset_id=None: {"id": ASSET_ID, "description": asset.description, "tags": asset.tags}
    asset = {"name": "Red Rocket", "layers": [{"name": "Ink", "strokes": [ink(0.1, 0.1, 0.2, 0.3)]}]}
    response = http.post("/api/assets", json=asset)
    assert response.json() == {"id": ASSET_ID, "description": "A friendly robot face.", "tags": ["robot", "face"], "tags_status": "auto"}
    response = http.post("/api/assets", json={**asset, "description": "My rocket", "tags": []})
    assert response.json()["description"] == "My rocket" and response.json()["tags"] == ["robot", "face"]
    http.assets.delete_asset.side_effect = AssetError("Asset not found.")
    assert http.delete(f"/api/assets/{ASSET_ID}").status_code == 404
    assert http.get("/api/assets", params={"type": "vehicle"}).status_code == 422


def test_art_math_counts_hand_ai_ink_time_and_colors():
    from backend.art import art_stats, color_family
    layers = [Layer.model_validate({"strokes": [
        {"color": "#dc2626", "width": 6, "points": [{"x": 0, "y": 0}, {"x": 0.3, "y": 0}], "ms": 1200, "seq": 1},
        {"color": "#2563eb", "width": 2, "points": [{"x": 0, "y": 0.5}, {"x": 0.1, "y": 0.5}], "ai": True, "seq": 2},
        {"color": "#000000", "width": 9, "erase": True, "points": [{"x": 0.1, "y": 0.1}], "ms": 300},
    ]})]
    stats = art_stats(layers)
    assert (stats["strokes"], stats["hand"], stats["ai"], stats["erasers"]) == (2, 1, 1, 1)
    assert stats["hand_share"] == 0.5 and stats["ink_px"] == 400 and stats["draw_ms"] == 1500
    assert stats["palette"] == ["#dc2626", "#2563eb"] and stats["colors"] == ["red", "blue"]
    assert [color_family(c) for c in ("#123b38", "#ffffff", "#f97316", "#78350f", "#94a3b8", "#7c3aed")] == [
        "black", "white", "orange", "brown", "gray", "purple"]
    guides = Layer.model_validate({"visible": False, "strokes": [{"color": "#4f8fe6", "width": 2, "points": [{"x": 0, "y": 0}], "kit": True}]})
    kit = Layer.model_validate({"strokes": [{"color": "#86efac", "width": 2, "points": [{"x": 0, "y": 0}], "kit": True}]})
    mixed = art_stats([guides, kit, *layers])
    assert (mixed["strokes"], mixed["kit"], mixed["hand"]) == (3, 1, 1)  # hidden guides don't count; kit isn't "hand"


def test_saving_an_asset_stores_art_math_and_snapshots_the_version():
    assets = offline_assets()
    assets.save_asset(Asset.model_validate({"name": "Doodle", "layers": [{"strokes": [ink(0, 0, 1, 1)]}]}))
    record = assets.assets.add.call_args.args[0][0]
    assert record["hand_share"] == 1.0 and record["colors"] == ["red"] and record["stats"]["strokes"] == 1
    query, snapshot = assets.versions.replace_one.call_args.args[:2]
    assert query == {"asset_id": record["id"], "version": 1, "owner": "tester"} and snapshot["stats"] == record["stats"] and snapshot["png"]


def test_assets_filter_by_how_they_were_made(client):
    assets = offline_assets()
    assets.assets.mongo.find = Mock()
    assets.assets.mongo.find.return_value.sort.return_value.limit.return_value = []
    assets.list_assets("", hand_min=0.8, color="red")
    assert assets.assets.mongo.find.call_args.args[0] == {"owner": "tester", "hand_share": {"$gte": 0.8}, "colors": "red"}
    with pytest.raises(AssetError, match="color must be"):
        assets.list_assets("", color="plaid")
    http, _ = client
    http.assets.list_assets.return_value = []
    http.get("/api/assets", params={"q": "rocket", "hand_min": "0.8", "color": "red"})
    http.assets.list_assets.assert_called_with("rocket", None, hand_min=0.8, color="red")
    assert http.get("/api/assets", params={"hand_min": "2"}).status_code == 422


def test_duplicate_check_endpoints_validate(client):
    http, _ = client
    http.ai.sketch.return_value = {"kind": "sketch", "strokes": []}
    assert http.post("/api/sparks/sketch", json={"prompt": "a cozy house"}).json()["kind"] == "sketch"
    assert http.post("/api/sparks/sketch", json={"prompt": "hi"}).status_code == 422
    http.assets.similar_to.return_value = [{"id": "x"}]
    assert http.post("/api/assets/similar", json={"layers": [{"strokes": [ink(0, 0, 1, 1)]}]}).json() == {"items": [{"id": "x"}]}
    assert http.post("/api/assets/similar", json={"layers": [{"strokes": []}]}).status_code == 422


# ---------------------------------------------------------------- four perspectives
def test_every_asset_is_embedded_four_ways():
    record = {"name": "Red Rocket", "type": "prop", "description": "Red body, blue window.", "tags": ["rocket", "prop"],
              "image": Image.new("RGB", (8, 8), "white")}
    look, about, tags = (part.inputs(record) for part in EMBED.parts)
    assert isinstance(look[0], Image.Image)  # the picture alone
    assert about == ["About: Red Rocket, a prop. Red body, blue window."] and tags == ["Tags: rocket prop"]
    assert len(EMBED.inputs(record)) == 3  # and all three together: the whole view
    assert VIEWS == {"whole": "embedding", "look": "embedding_part0", "meaning": "embedding_part1", "tags": "embedding_part2"}
    assert meaning({"name": "Fox", "type": "character"}) == "Fox, a character."
    library = SimpleNamespace(atlas=MagicMock())
    Assets(library)
    assert library.atlas.collection.call_args.kwargs["late"] is True  # cinematlas stores one vector per part, too


def test_one_query_is_embedded_once_and_ranked_by_every_view_then_blended():
    assets = offline_assets()
    assets.assets._query_vector.return_value = [0.1, 0.2]
    ranked = {"embedding": [row("rocket", 0.80), row("ship", 0.78), row("pine", 0.55)],
              "embedding_part0": [row("ship", 0.61), row("rocket", 0.60)],
              "embedding_part1": [row("rocket", 0.70), row("fox", 0.65), row("pine", 0.52)],
              "embedding_part2": []}
    assets.assets._vector_search.side_effect = lambda path, vector, k, where: ranked[path]
    found = assets.perspectives(inputs=["a spaceship"], where={"owner": "tester", "type": "prop"}, limit=5)
    assets.assets._query_vector.assert_called_once_with(["a spaceship"])
    searched = [(call.args[0], call.args[3]) for call in assets.assets._vector_search.call_args_list]
    assert searched == [(path, {"owner": "tester", "type": "prop"}) for path in VIEWS.values()]  # filters apply to every view
    assert [hit["id"] for hit in found["views"]["whole"]] == ["rocket", "ship"]  # each view drops what's far below its best
    assert [hit["id"] for hit in found["views"]["meaning"]] == ["rocket", "fox"]
    assert [hit["id"] for hit in found["blend"]] == ["rocket", "ship", "fox"]
    assert found["blend"][0]["ranks"] == {"whole": 1, "look": 2, "meaning": 1}
    assert found["timing"]["embeddings"] == 1 and found["timing"]["searches"] == 4


def test_an_asset_is_its_own_query_view_for_view_with_no_embedding():
    assets = offline_assets()
    assets.assets.mongo.find_one.return_value = {"id": ASSET_ID, "name": "Red Rocket", "embedding": [1.0], "embedding_part0": [2.0],
                                                 "embedding_part1": [3.0]}  # no tags yet: no tags view
    assets.assets._vector_search.side_effect = lambda path, vector, k, where: [row(ASSET_ID, 1.0), row(OTHER_ID, 0.9)]
    found = assets.perspectives(asset_id=ASSET_ID)
    assets.assets._query_vector.assert_not_called()
    assert [(call.args[0], call.args[1]) for call in assets.assets._vector_search.call_args_list] == [
        ("embedding", [1.0]), ("embedding_part0", [2.0]), ("embedding_part1", [3.0])]
    assert set(found["views"]) == {"whole", "look", "meaning"} and found["of"]["name"] == "Red Rocket"
    assert all(hit["id"] != ASSET_ID for hits in found["views"].values() for hit in hits)  # never itself
    assert found["timing"]["embeddings"] == 0
    assets.assets.mongo.find_one.return_value = None
    with pytest.raises(AssetError, match="not found"):
        assets.perspectives(asset_id=ASSET_ID)


def test_blending_rewards_agreement_and_spread_keeps_hits_near_the_best():
    views = {"whole": [row("a", 0.9), row("b", 0.8)], "look": [row("b", 0.5), row("c", 0.4)], "meaning": [row("b", 0.7)]}
    assert [hit["id"] for hit in blend(views)] == ["b", "a", "c"]  # second, first, and first beats first alone
    assert [r["id"] for r in within_spread([row("a", 0.785), row("b", 0.73), row("c", 0.68)])] == ["a", "b"]
    assert within_spread([]) == []


def test_assets_saved_before_the_views_existed_are_embedded_again_once():
    assets = offline_assets()
    png = base64.b64encode(b"\x89PNG").decode()
    assets.assets.mongo.find.return_value = [{"id": ASSET_ID, "_key": ASSET_ID, "name": "Old", "type": "prop", "png": png}]
    assert assets.reembed_missing_views() == 1
    query = assets.assets.mongo.find.call_args.args[0]
    assert query == {"embedding_part0": {"$exists": False}, "png": {"$exists": True}}
    (sent,) = assets.assets.add.call_args.args[0]
    assert sent["image"] == b"\x89PNG" and "_key" not in sent and sent["name"] == "Old"


def test_search_endpoint_mixes_words_sketch_and_picture_into_one_query(client):
    http, _ = client
    http.assets.perspectives.return_value = {"blend": [], "views": {}, "timing": {"embeddings": 1}}
    picture = io.BytesIO()
    Image.new("RGBA", (40, 20), (255, 0, 0, 128)).save(picture, "PNG")
    data_url = "data:image/png;base64," + base64.b64encode(picture.getvalue()).decode()
    body = {"text": "a red rocket", "layers": [{"strokes": [ink(0.1, 0.1, 0.4, 0.4)]}], "image": data_url, "type": "prop", "hand_min": 0.8}
    assert http.post("/api/assets/search", json=body).json()["query"] == ["sketch", "picture", "words"]
    kwargs = http.assets.perspectives.call_args.kwargs
    sketch, photo, words = kwargs["inputs"]
    assert isinstance(sketch, Image.Image) and photo.mode == "RGB" and photo.size == (40, 20) and words == "a red rocket"
    assert kwargs["where"] == {"owner": "tester", "type": "prop", "hand_share": {"$gte": 0.8}}
    http.post("/api/assets/search", json={"asset_id": ASSET_ID})
    assert http.assets.perspectives.call_args.kwargs["asset_id"] == ASSET_ID
    for bad in ({}, {"asset_id": ASSET_ID, "text": "and words"}, {"layers": [{"strokes": []}]},
                {"image": "data:image/gif;base64,R0lG"}, {"image": "data:image/png;base64,bm90IGFuIGltYWdl"}):
        assert http.post("/api/assets/search", json=bad).status_code == 422, bad
    with pytest.raises(ValidationError):
        AssetSearch.model_validate({"text": "x", "limit": 99})


# ---------------------------------------------------------------- exports
FOX = [
    {"name": "Rough", "visible": False, "opacity": 0.4, "strokes": [ink(0.1, 0.1, 0.9, 0.9, "#64748b")]},
    {"name": "Color", "opacity": 0.8, "strokes": [
        {"color": "#9a3412", "width": 4, "fill": "#fb923c", "points": [{"x": 0.4, "y": 0.4}, {"x": 0.6, "y": 0.4}, {"x": 0.5, "y": 0.6}]},
        {"color": "#000000", "width": 20, "erase": True, "points": [{"x": 0.5, "y": 0.45}]},
        ink(0.45, 0.5, 0.55, 0.5, "#9a3412")]},
    {"name": "Line ✦", "strokes": [ink(0.3, 0.3, 0.7, 0.3, "#1c1917"), ink(0.3, 0.35, 0.4, 0.35, "#1c1917", ai=True)]},
]
LAYERS = [Layer.model_validate(layer) for layer in FOX]


def test_pressure_strokes_become_runs_of_equal_width_like_the_studio_paints_them():
    stroke = Stroke.model_validate({"color": "#000000", "width": 10, "points": [
        {"x": 0, "y": 0, "pressure": 0.5}, {"x": 0.1, "y": 0, "pressure": 0.5}, {"x": 0.2, "y": 0, "pressure": 0.5},
        {"x": 0.3, "y": 0, "pressure": 1}, {"x": 0.4, "y": 0, "pressure": 1}]})
    runs = pressure_runs(stroke)
    assert [(width, len(points)) for width, points in runs] == [(8, 3), (12, 3)]  # width * (0.25 + pressure)
    dot = Stroke.model_validate({"color": "#000000", "width": 10, "points": [{"x": 0.5, "y": 0.5}]})
    assert pressure_runs(dot) == [(8, dot.points)]


def test_svg_keeps_named_layers_visibility_opacity_erasers_and_ai_provenance():
    data, media, name = export("svg", LAYERS, {"name": "Little Fox", "version": 3, "description": "A fox & friend"})
    svg = data.decode()
    assert media == "image/svg+xml" and name == "little-fox-v3.svg"
    assert svg.count('inkscape:groupmode="layer"') == 3
    assert 'inkscape:label="Rough" stroke-linecap="round" stroke-linejoin="round" opacity="0.4" style="display:none"' in svg
    assert 'inkscape:label="Line ✦"' in svg and "<desc>A fox &amp; friend</desc>" in svg
    assert '<mask id="erase-1-1"' in svg and svg.index('mask="url(#erase-1-1)"') < svg.index('stroke="#9a3412" fill="none"><path d="M450')
    assert svg.count('class="ai"') == 1 and 'fill="#fb923c" stroke="none"' in svg
    trimmed = export("svg", LAYERS, {"name": "x"}, trim=True)[0].decode()
    assert 'viewBox="0 0 1000 650"' in svg and 'viewBox="0 0 1000 650"' not in trimmed


def test_psd_is_layered_named_hidden_and_composites_like_the_studio():
    psd_tools = pytest.importorskip("psd_tools")
    data, media, _ = export("psd", LAYERS, {"name": "Little Fox"}, scale=2)
    assert data[:4] == b"8BPS" and media == "image/vnd.adobe.photoshop"
    psd = psd_tools.PSDImage.open(io.BytesIO(data))
    assert psd.size == (2000, 1300)
    assert [(layer.name, layer.visible, layer.opacity) for layer in psd] == [("Rough", False, 102), ("Color", True, 204), ("Line ✦", True, 255)]
    merged, studio = psd.topil(), render_sheet(LAYERS, 2)
    assert merged.getchannel("A").tobytes() == studio.getchannel("A").tobytes()
    assert merged.getpixel((1000, 390)) == studio.getpixel((1000, 390)) == (28, 25, 23, 255)  # the line, opaque
    faded = studio.getpixel((1000, 700))  # the Color layer's fill at 80%: un-matted back within rounding
    assert faded[3] == 204 and all(abs(a - b) <= 2 for a, b in zip(merged.getpixel((1000, 700)), faded))


def test_packbits_round_trips():
    def unpack(data):
        out, i = bytearray(), 0
        while i < len(data):
            n = data[i]
            i += 1
            if n < 128:
                out += data[i:i + n + 1]
                i += n + 1
            elif n > 128:
                out += bytes([data[i]]) * (257 - n)
                i += 1
        return bytes(out)
    for row_ in (b"", b"a", b"\0" * 300, b"ab" * 200, b"\0\0\1\1\1\2" * 90 + b"\xff" * 129):
        assert unpack(packbits(row_)) == row_


def test_ora_png_and_the_pack():
    ora = zipfile.ZipFile(io.BytesIO(export("ora", LAYERS, {"name": "x"})[0]))
    assert ora.namelist()[0] == "mimetype" and ora.read("mimetype") == b"image/openraster"
    stack = ora.read("stack.xml").decode()
    assert stack.index('name="Line ✦"') < stack.index('name="Rough"') and 'visibility="hidden"' in stack  # top layer first
    png = Image.open(io.BytesIO(export("png", LAYERS, {"name": "x"}, trim=True)[0]))
    assert png.mode == "RGBA" and png.size < (1000, 650) and png.getpixel((0, 0))[3] == 0
    pack = zipfile.ZipFile(io.BytesIO(export("zip", LAYERS, {"name": "Little Fox", "tags": ["fox"], "history": [{"by": "ai"}]})[0]))
    assert {"little-fox.svg", "little-fox.psd", "little-fox.ora", "little-fox.png", "little-fox-trimmed.png",
            "layers/01-rough.png", "layers/02-color.png", "layers/03-line.png", "strokes.json", "metadata.json", "README.txt"} <= set(pack.namelist())
    meta = json.loads(pack.read("metadata.json"))
    assert meta["authorship"] == {"strokes": 5, "by_hand": 4, "ai": 1, "kit": 0} and meta["history"] == [{"by": "ai"}]
    assert json.loads(pack.read("strokes.json"))["layers"][2]["strokes"][1]["ai"] is True
    with pytest.raises(ValueError, match="scale"):
        export("png", LAYERS, {"name": "x"}, scale=9)


def test_export_endpoints_serve_downloads_of_any_version_or_the_canvas(client):
    http, _ = client
    http.assets.get_asset.return_value = {"id": ASSET_ID, "name": "Little Fox", "type": "character", "version": 3, "layers": FOX}
    response = http.get(f"/api/assets/{ASSET_ID}/export.psd", params={"scale": 2})
    assert response.status_code == 200 and response.content[:4] == b"8BPS"
    assert response.headers["content-disposition"] == 'attachment; filename="little-fox-v3.psd"'
    http.assets.version_layers.return_value = FOX[2:]
    response = http.get(f"/api/assets/{ASSET_ID}/export.svg", params={"version": 1})
    assert "little-fox-v1.svg" in response.headers["content-disposition"] and response.text.count('groupmode="layer"') == 1
    http.assets.version_layers.return_value = None
    assert http.get(f"/api/assets/{ASSET_ID}/export.svg", params={"version": 7}).status_code == 404
    assert http.get(f"/api/assets/{ASSET_ID}/export.gif").status_code == 422
    assert http.get(f"/api/assets/{ASSET_ID}/export.png", params={"scale": 5}).status_code == 422
    canvas = http.post("/api/export/zip", json={"name": "Sketch", "layers": FOX})
    assert canvas.status_code == 200 and "sketch.zip" in canvas.headers["content-disposition"]
    assert http.post("/api/export/svg", json={"name": "Sketch", "layers": []}).status_code == 422


# ---------------------------------------------------------------- ingest: the artist's own files, pixels intact
def test_layered_files_come_in_bottom_to_top_with_names_opacity_and_visibility():
    from backend import ingest
    sky = {"name": "Sky", "opacity": 0.5, "strokes": [ink(0, 0.1, 1, 0.1, "#0000ff")]}
    fox = {"name": "Fox", "strokes": [ink(0.2, 0.6, 0.5, 0.8, "#ff6600")]}
    notes = {"name": "Notes", "visible": False, "strokes": [ink(0.7, 0.2, 0.9, 0.3, "#00ff00")]}
    stack = [Layer.model_validate(layer) for layer in (sky, fox, notes)]
    for fmt in ("psd", "ora"):  # Photoshop, Procreate, Clip Studio export PSD; Krita, GIMP, MyPaint export ORA
        parsed = ingest.read(f"fox.{fmt}", export(fmt, stack, {"name": "Fox"}, scale=2)[0])
        assert (parsed.format, parsed.width, parsed.height) == (fmt, 2000, 1300)
        assert [(layer.name, layer.visible, round(layer.opacity, 2)) for layer in parsed.layers] == [
            ("Sky", True, 0.5), ("Fox", True, 1.0), ("Notes", False, 1.0)]
        fox_layer = parsed.layers[1]
        assert fox_layer.image.getbbox() == (0, 0, *fox_layer.image.size) and fox_layer.left > 300  # trimmed, in place
    many = [Layer.model_validate({"name": f"L{i}", "strokes": [ink(i / 20, 0.5, i / 20 + 0.02, 0.6)]}) for i in range(12)]
    parsed = ingest.read("cast.psd", export("psd", many, {"name": "Cast"})[0])
    assert len(parsed.layers) == ingest.MAX_IMPORTED_LAYERS and parsed.layers[0].name == "Merged (3 layers)" and parsed.file_layers == 12
    with pytest.raises(ingest.IngestError, match="Share → PSD"):
        ingest.read("fox.procreate", b"PK\x03\x04not really")
    with pytest.raises(ingest.IngestError, match="PSD, OpenRaster"):
        ingest.read("notes.txt", b"hello")


def test_imported_pixels_render_first_erasers_cut_them_and_svg_embeds_them():
    from backend.library import RASTERS, render_image
    from backend.models import RasterRef
    red = Image.new("RGBA", (100, 50), (255, 0, 0, 255))
    token = RASTERS.set(lambda raster_id: red if raster_id == "a" * 64 else None)
    try:
        layer = Layer(name="Painted", raster=RasterRef(id="a" * 64, x=0.1, y=0.1, w=0.4, h=0.4),
                      strokes=[Stroke.model_validate(ink(0.3, 0.3, 0.3, 0.3, "#000000", erase=True, width=30))])
        image = render_image([layer])
        assert image.getpixel((150, 100)) == (255, 0, 0)  # the artist's pixels, where they were painted
        assert image.getpixel((300, 195)) == (255, 255, 255)  # an Underdraw eraser cuts through them
        assert image.getpixel((600, 400)) == (255, 255, 255)
        svg = export("svg", [layer], {"name": "Painted"})[0].decode()
        assert '<image x="100" y="65" width="400" height="260"' in svg and "data:image/png;base64," in svg
    finally:
        RASTERS.reset(token)


def test_a_document_is_fitted_whole_and_centered_and_its_pixels_are_stored_once():
    from backend.ingest import FileLayer, Parsed
    assets = offline_assets()
    parsed = Parsed("psd", 2000, 1000, [FileLayer("Body", Image.new("RGBA", (400, 200), (0, 0, 0, 255)), 200, 100)], 1)
    (layer,) = assets.ingest_layers(parsed)
    assert (layer.raster.x, layer.raster.y, layer.raster.w, layer.raster.h) == (0.1, round((75 + 50) / 650, 5), 0.2, round(100 / 650, 5))
    where, change = assets.rasters.update_one.call_args.args
    assert where == {"id": layer.raster.id, "owner": "tester"} and "$setOnInsert" in change  # content-addressed: never stored twice
    assert assets.rasters.update_one.call_args.kwargs == {"upsert": True}


@pytest.mark.parametrize("filename, name", [
    ("fox_final_v3.psd", "Fox"), ("Hero_Turnaround_FINAL.psd", "Hero Turnaround"), ("red-rocket copy 2.ora", "Red Rocket"),
    ("IMG_1234.png", ""), ("Untitled.psd", ""),
])
def test_an_import_is_named_by_the_artists_own_file_name(filename, name):
    from backend.assets import name_from_file
    assert name_from_file(filename) == name


def test_import_makes_an_asset_then_versions_it_and_skips_an_unchanged_file(client):
    from backend.models import RasterRef
    http, _ = client
    painted = Layer(name="Fox", raster=RasterRef(id="b" * 64, x=0.1, y=0.1, w=0.5, h=0.5))
    http.assets.ingest_layers.return_value = [painted]
    http.assets.find_imported.return_value = None
    http.ai.describe.return_value = {"name": "Orange Fox", "type": "character", "description": "An orange fox.", "tags": ["fox"]}
    headers = {"X-Filename": "fox_final_v3.psd", "Content-Type": "application/octet-stream"}
    psd = export("psd", [Layer.model_validate({"name": "Fox", "strokes": [ink(0.2, 0.2, 0.6, 0.6)]})], {"name": "Fox"})[0]
    made = http.post("/api/import", content=psd, headers=headers).json()
    asset = http.assets.save_asset.call_args.args[0]
    assert made["status"] == "new" and made["imported"]["format"] == "psd"
    assert (asset.name, asset.type, asset.source.file, asset.history[0].action) == ("Fox", "character", "fox_final_v3.psd", "Imported")

    drawn = {"name": "Whiskers", "strokes": [ink(0.3, 0.3, 0.4, 0.3)]}  # drawn in Underdraw over the import
    previous = {"id": ASSET_ID, "name": "Fox", "type": "character", "version": 1, "updated_at": "t", "description": "", "tags": ["fox"],
                "layers": [painted.model_dump(), drawn]}
    http.assets.find_imported.return_value = previous
    assert http.post("/api/import", content=psd, headers=headers).json()["status"] == "unchanged"
    http.assets.ingest_layers.return_value = [painted.model_copy(update={"raster": painted.raster.model_copy(update={"id": "c" * 64})})]
    again = http.post("/api/import", content=psd, headers=headers).json()
    asset, asset_id = http.assets.save_asset.call_args.args
    assert again["status"] == "version" and asset_id == ASSET_ID and again["imported"]["kept"] == 1
    assert [layer.name for layer in asset.layers] == ["Fox", "Whiskers"] and asset.history[0].action == "Re-imported"
    assert http.post("/api/import", content=b"hello", headers={**headers, "X-Filename": "notes.txt"}).status_code == 422


def test_layer_pixels_are_served_only_from_the_members_own_store(client):
    http, _ = client
    http.assets.raster_png.return_value = None
    assert http.get(f"/api/rasters/{'d' * 64}").status_code == 404
    assert http.get("/api/rasters/not-a-hash").status_code == 422
    http.assets.raster_png.return_value = b"\x89PNG"
    response = http.get(f"/api/rasters/{'d' * 64}")
    assert response.content == b"\x89PNG" and "immutable" in response.headers["cache-control"]


def test_list_assets_includes_search_scores():
    assets = offline_assets()
    hit_dict = {"id": ASSET_ID, "name": "Fox", "type": "character", "version": 1, "updated_at": "t"}

    class ScoredHit(dict):
        score = 0.87341

    assets.assets.search.return_value.rerank.return_value.limit.return_value.where.return_value = [ScoredHit(hit_dict)]
    found = assets.list_assets("fox")
    assert found[0]["score"] == 0.8734


def test_organize_bulk_delete_and_clear_library_are_owner_scoped(client):
    from backend.models import AssetMetadataUpdate
    assets = offline_assets()
    assets.assets.mongo.find_one.return_value = {
        "id": ASSET_ID, "name": "Old Name", "type": "prop", "description": "Old", "tags": ["a"],
        "version": 1, "created_at": "t", "updated_at": "t", "history": [],
        "layers": [{"name": "Ink", "strokes": [ink(0.1, 0.1, 0.5, 0.5)]}],
    }
    updated = assets.update_metadata(ASSET_ID, AssetMetadataUpdate(name="New Name", type="character", tags=["fox", "hero"]))
    assert updated["name"] == "New Name" and updated["type"] == "character"
    saved_doc = assets.assets.add.call_args.args[0][0]
    assert saved_doc["history"][-1]["action"] == "Organized"

    assets.assets.mongo.delete_many.return_value = SimpleNamespace(deleted_count=2)
    assert assets.delete_many([ASSET_ID, OTHER_ID, ASSET_ID]) == 2
    assert assets.assets.mongo.delete_many.call_args.args[0] == {"id": {"$in": [ASSET_ID, OTHER_ID]}, "owner": "tester"}

    assets.assets.mongo.name = "assets"
    assets.versions.name = "asset_versions"
    assets.sparks.name = "sparks"
    assets.rasters.name = "rasters"
    assets.versions.delete_many.return_value = SimpleNamespace(deleted_count=3)
    assets.sparks.delete_many.return_value = SimpleNamespace(deleted_count=1)
    assets.rasters.delete_many.return_value = SimpleNamespace(deleted_count=0)
    cleared = assets.clear_library()
    assert cleared["asset_versions"] == 3 and all(store.delete_many.call_args.args[0] == {"owner": "tester"} for store in assets.stores)

    http, _ = client
    http.assets.update_metadata.return_value = {"id": ASSET_ID, "name": "Renamed"}
    assert http.patch(f"/api/assets/{ASSET_ID}", json={"name": "Renamed"}).json()["name"] == "Renamed"
    assert http.patch(f"/api/assets/{ASSET_ID}", json={}).status_code == 422
    http.assets.delete_many.return_value = 2
    http.assets.counts.return_value = {"assets": 1}
    assert http.post("/api/assets/bulk-delete", json={"ids": [ASSET_ID, OTHER_ID]}).json() == {"deleted": 2, "library": {"assets": 1}}
    http.assets.organize_many.return_value = 2
    assert http.post("/api/assets/bulk-organize", json={"ids": [ASSET_ID, OTHER_ID], "type": "fx", "add_tags": ["fire"]}).json() == {"updated": 2}
    http.assets.clear_library.return_value = {"assets": 1}
    http.assets.counts.return_value = {"assets": 0}
    assert http.delete("/api/library").json() == {"removed": {"assets": 1}, "library": {"assets": 0}}


def test_prebaked_catalog_lists_renders_and_imports_without_ai(client):
    from backend.prebaked import PREBAKED
    http, _ = client
    http.assets.imported_catalog.return_value = {"little-fox": ASSET_ID}
    cat = http.get("/api/catalog").json()["items"]
    assert len(cat) == len(PREBAKED) and any(item["slug"] == "little-fox" and item["imported_id"] == ASSET_ID for item in cat)
    assert http.get("/api/catalog/wizard-hat").json()["name"] == "Wizard Hat"
    assert http.get("/api/catalog/cozy-lantern").status_code == 404
    assert http.get("/api/catalog/no-such-item").status_code == 404
    png = http.get("/api/catalog/wizard-hat/image")
    assert png.status_code == 200 and png.content[:4] == b"\x89PNG"
    http.assets.import_prebaked.return_value = [{"id": OTHER_ID, "name": "Wizard Hat"}]
    http.assets.counts.return_value = {"assets": 2}
    res = http.post("/api/catalog/import", json={"slugs": ["wizard-hat"]}).json()
    assert res["imported"][0]["name"] == "Wizard Hat" and res["library"]["assets"] == 2
    assert http.post("/api/catalog/import", json={}).status_code == 422

