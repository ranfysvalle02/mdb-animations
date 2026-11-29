"""Bring saved assets up to date (safe to re-run): python -m backend.backfill

- Art math (stroke counts, hand share, ink, colors) and a snapshot of the current version: metadata only.
- Per-view vectors (whole, look, meaning, tags) for assets saved before they existed: billable Voyage calls, once.
"""

from backend.art import art_stats
from backend.assets import Assets
from backend.library import Library
from backend.models import Layer


def main() -> None:
    library = Library()
    try:
        assets = Assets(library)
        updated = 0
        for record in assets.assets.mongo.find({"owner": {"$exists": True}}, {"_id": 0, "image": 0}):
            mine = assets.scoped(record["owner"])
            stats = art_stats([Layer.model_validate(layer) for layer in record["layers"]])
            assets.assets.mongo.update_one(mine.q({"id": record["id"]}), {"$set": {
                "stats": stats, "hand_share": stats["hand_share"], "colors": stats["colors"]}})
            if not assets.versions.count_documents(mine.q({"asset_id": record["id"], "version": record["version"]})):
                mine.snapshot_version({**record, "stats": stats})
            updated += 1
        print(f"Assets: art math and version snapshots for {updated} asset(s).", flush=True)
        print(f"Assets: {assets.reembed_missing_views()} embedded four ways.", flush=True)
    finally:
        library.close()


if __name__ == "__main__":
    main()
