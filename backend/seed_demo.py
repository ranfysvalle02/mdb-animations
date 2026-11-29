"""Seed the shared demo library (billable Voyage calls): python -m backend.seed_demo

It's written as the ``demo`` owner; members copy it into their own library with one tap.
"""

from backend.auth import DEMO_OWNER
from backend.backfill import main as backfill
from backend.demo import act_as, build, call, pattern_set, redesign_rocket, rocket, seed_fox

TWIN = "Rocket Ship"


def seed_twin() -> None:
    """A second artist's rocket, saved as its own asset: what "you may already have this" exists to catch."""
    call("POST", "/api/assets", {
        "name": TWIN, "type": "prop", "tags": ["rocket", "prop"],
        "description": "Sam's rocket for the city scenes (drawn before anyone checked the library).",
        "layers": [{"name": "Rocket", "strokes": rocket("#b91c1c", "#fb923c", "#7dd3fc", 1.08)}]})
    print(f"Asset '{TWIN}': a near-duplicate of Red Rocket. Its look view finds it; so does 'Similar'.")


def main() -> None:
    act_as(DEMO_OWNER)
    names = {item["name"] for item in call("GET", "/api/assets")["items"]}
    made = build(skip=names)  # only what the demo library doesn't have yet (safe to re-run)
    if "rocket" in made:
        made["rocket"] = redesign_rocket(made["rocket"])
    print("Assets added:", ", ".join(asset["name"] for asset in made.values()) or "none (the demo library is complete)")
    if TWIN not in names:
        seed_twin()
    if "Little Fox" not in names:
        seed_fox()
        print("Asset 'Little Fox': 3 versions from doodle to finished. Its page has the evolution and 'Watch it being made'.")
    patterned = pattern_set(names)
    if patterned:
        print(f"Assets for Patterns: {', '.join(patterned)} (a moon and a pizza rhyme; a saucer means what the rocket means).")
    backfill()
    print("Demo library ready: open the studio, sign up, and tap 'Start with the demo library'.")


if __name__ == "__main__":
    main()
