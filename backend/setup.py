import time

from pymongo.errors import OperationFailure

from backend.assets import Assets
from backend.auth import DEMO_OWNER
from backend.library import Library

# Underdraw used to animate: scenes, their frames and elements, motion takes, and public share links. Those are gone
# (asset generation and search come first), so is their data. Assets, their versions and sparks, and accounts are kept.
RETIRED = ("shots", "shot_elements", "shot_frames", "shares", "animations", "clips", "clip_media.files", "clip_media.chunks")
IDEAS = "drawings"  # ideas, a second kind of save: adopted as assets, then dropped


def recreate_index(collection) -> None:
    """Atlas Local rejects in-place vector index updates; documents are untouched by this."""
    mongo, name = collection.mongo, collection.index_name
    mongo.drop_search_index(name)
    deadline = time.monotonic() + 300
    while list(mongo.list_search_indexes(name)):
        if time.monotonic() > deadline:
            raise TimeoutError(f"Search index {name!r} was not dropped within 5 minutes.")
        time.sleep(2)


def ensure(collection) -> None:
    try:
        collection.setup(timeout_s=600)
    except OperationFailure as exc:
        if "mappings" not in str(exc):
            raise
        print(f"{collection.mongo.name}: index definition changed; recreating it (data is kept).", flush=True)
        recreate_index(collection)
        collection.setup(timeout_s=600)
    print(f"{collection.mongo.name}: collection and Voyage vector index are ready.", flush=True)


def drop_retired(database, extra: tuple[str, ...] = ()) -> None:
    names = set(database.list_collection_names())
    for name in RETIRED + extra:
        if name not in names:
            continue
        if not name.startswith("clip_media."):
            for index in database[name].list_search_indexes():
                database[name].drop_search_index(index["name"])
        database.drop_collection(name)
        print(f"Retired: dropped {name}.", flush=True)


def adopt_ideas(assets, database) -> tuple[str, ...]:
    """Every save is an asset now. Ideas become assets (embedded four ways); their collection goes only if all made it."""
    if IDEAS not in database.list_collection_names():
        return ()
    adopted, failed = assets.adopt_ideas(database[IDEAS])
    if adopted:
        print(f"Ideas: {adopted} adopted as assets (type 'other').", flush=True)
    if failed:
        print(f"Ideas: {failed} couldn't be adopted; the {IDEAS} collection is kept.", flush=True)
        return ()
    return (IDEAS,)


def main() -> None:
    library = Library()
    try:
        assets = Assets(library)
        for collection in assets.collections:
            ensure(collection)
        # Sparks nobody kept on a saved asset expire on their own.
        assets.sparks.create_index("expires_at", expireAfterSeconds=0)
        assets.sparks.create_index([("owner", 1), ("asset_id", 1), ("created_at", -1)])
        assets.rasters.create_index([("owner", 1), ("id", 1)], unique=True)
        assets.assets.mongo.create_index([("owner", 1), ("source.file", 1)])
        drop_retired(library.database, adopt_ideas(assets, library.database))
        # Assets saved before the four perspectives existed get their per-view vectors (billable, once each).
        redone = assets.reembed_missing_views()
        if redone:
            print(f"assets: embedded {redone} asset(s) four ways (whole, look, meaning, tags).", flush=True)
        shelved = assets.shelve_linked_sparks()
        if shelved:
            print(f"sparks: {shelved} asset shelf(s) moved onto their asset documents.", flush=True)
        # Work saved before accounts existed becomes the shared demo library members can copy.
        moved = assets.claim_unowned(DEMO_OWNER)
        if any(moved.values()):
            print(f"Accounts: assigned pre-account work an owner {moved}.", flush=True)
    finally:
        library.close()


if __name__ == "__main__":
    main()
