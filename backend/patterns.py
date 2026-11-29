"""Patterns: what Voyage notices across a library that an artist scrolling thumbnails would miss.

Every asset already carries four Voyage vectors (whole, look, meaning, tags). Comparing them, view against view,
costs no new embeddings and turns the library into a map of opportunities:

- twins: near-duplicates by look or as a whole (merge them, or keep one as a version of the other);
- rhymes: they *look* alike but *mean* different things (a silhouette worth reusing, or a design that's too samey);
- drift: they *mean* the same but *look* different (one idea drawn two ways: pick a model sheet);
- themes: groups by meaning, with the asset types each one lacks (a beach set with props but no backdrop);
- loners: one of a kind (grow variations, or give it company).

Similarities are compared within each view as z-scores: raw cosine scales differ between views (pictures against
pictures score higher than words against words), so "unusually close for this view" is the signal.
"""

from collections import Counter

import numpy as np

MIN_ASSETS = 4
GAP_TYPES = ("character", "prop", "environment")
GENERIC_TAGS = {"character", "prop", "environment", "backdrop", "fx", "other", "asset"}  # they name the type, not a theme
# Cosine thresholds, calibrated on voyage-multimodal-3.5 (unrelated drawings average about 0.46 in every view): a twin
# looks nearly identical (look view) or is nearly the same asset as a whole; a loner's nearest neighbor is far off.
TWIN_LOOK, TWIN_WHOLE = 0.95, 0.92
LONER = 0.75
PAIRS = 4
LEAD, GAP = 1.5, 1.5  # z-scores: how unusual the closeness must be, and by how much more than in the other view


def unit(rows: list[list[float]]) -> np.ndarray:
    matrix = np.asarray(rows, dtype=np.float64)
    norms = np.linalg.norm(matrix, axis=1, keepdims=True)
    return matrix / np.where(norms == 0, 1, norms)


def zscores(sim: np.ndarray, upper: tuple[np.ndarray, np.ndarray]) -> np.ndarray:
    values = sim[upper]
    std = values.std() or 1.0
    return (sim - values.mean()) / std


def kmeans(points: np.ndarray, k: int, rounds: int = 25) -> np.ndarray:
    """Spherical k-means with a deterministic farthest-point start (the same library always gets the same themes)."""
    centers = [points[int(np.argmax(points @ points.mean(axis=0)))]]
    while len(centers) < k:
        nearest = np.max(points @ np.asarray(centers).T, axis=1)
        centers.append(points[int(np.argmin(nearest))])
    centers = np.asarray(centers)
    labels = np.zeros(len(points), dtype=int)
    for _ in range(rounds):
        labels = np.argmax(points @ centers.T, axis=1)
        moved = np.asarray([points[labels == c].mean(axis=0) if np.any(labels == c) else centers[c] for c in range(k)])
        moved /= np.where(np.linalg.norm(moved, axis=1, keepdims=True) == 0, 1, np.linalg.norm(moved, axis=1, keepdims=True))
        if np.allclose(moved, centers):
            break
        centers = moved
    return labels


def find(records: list[dict]) -> dict:
    """``records``: {"card": <asset summary>, "type", "tags", "vectors": {"whole", "look", "meaning"}} per asset."""
    usable = [r for r in records if all(r["vectors"].get(view) for view in ("whole", "look", "meaning"))]
    n = len(usable)
    if n < MIN_ASSETS:
        return {"count": n, "enough": False, "need": MIN_ASSETS}
    upper = np.triu_indices(n, k=1)
    sims = {view: unit([r["vectors"][view] for r in usable]) for view in ("whole", "look", "meaning")}
    sims = {view: matrix @ matrix.T for view, matrix in sims.items()}
    z = {view: zscores(sim, upper) for view, sim in sims.items()}
    cards = [r["card"] for r in usable]

    def pair(i: int, j: int) -> dict:
        return {"a": cards[i], "b": cards[j], "scores": {view: round(float(sims[view][i, j]), 4) for view in sims},
                "z": {view: round(float(z[view][i, j]), 2) for view in z}}

    ii, jj = upper
    twin_mask = (sims["look"][upper] >= TWIN_LOOK) | (sims["whole"][upper] >= TWIN_WHOLE)
    twins = sorted(zip(ii[twin_mask], jj[twin_mask]), key=lambda p: -sims["whole"][p])[:PAIRS]
    taken = {frozenset(p) for p in twins}

    def ranked(lead: str, lag: str) -> list[dict]:
        gap = z[lead][upper] - z[lag][upper]
        # Unusually close in one view, and much less so in the other.
        keep = (z[lead][upper] >= LEAD) & (gap >= GAP) & ~twin_mask
        chosen, used = [], set()
        for k in np.argsort(-gap):
            if not keep[k]:
                continue
            i, j = int(ii[k]), int(jj[k])
            if frozenset((i, j)) in taken or i in used or j in used:  # spread insights across the library
                continue
            chosen.append(pair(i, j))
            used |= {i, j}
            taken.add(frozenset((i, j)))
            if len(chosen) == PAIRS:
                break
        return chosen

    rhymes = ranked("look", "meaning")
    drift = ranked("meaning", "look")

    # Loners: whose nearest neighbor (whole view) is unusually far.
    whole = sims["whole"].copy()
    np.fill_diagonal(whole, -1)
    nearest = whole.max(axis=1)
    cut = min(nearest.mean() - nearest.std(), LONER)
    loners = [{"asset": cards[i], "nearest": round(float(nearest[i]), 4)}
              for i in np.argsort(nearest)[:3] if nearest[i] < cut]

    # Themes: k-means on meaning, labeled by shared tags, with the types each theme still lacks.
    meaning = unit([r["vectors"]["meaning"] for r in usable])
    k = max(2, min(8, round((n / 2) ** 0.5)))
    labels = kmeans(meaning, k)
    themes = []
    for c in range(k):
        members = [i for i in range(n) if labels[i] == c]
        if len(members) < 3:
            continue
        centroid = meaning[members].mean(axis=0)
        members.sort(key=lambda i: -float(meaning[i] @ centroid))
        tags = Counter(tag for i in members for tag in usable[i].get("tags", []))
        shared = [tag for tag, count in tags.most_common() if count >= 2 and tag not in GENERIC_TAGS][:2]
        label = " · ".join(shared[:2]) or cards[members[0]]["name"]
        types = Counter(usable[i].get("type", "other") for i in members)
        missing = [t for t in GAP_TYPES if not types.get(t)]
        names = ", ".join(cards[i]["name"] for i in members[:4])
        article = "an" if missing and missing[0][0] in "aeiou" else "a"
        seed = (f"{article} {missing[0]} that belongs with {names} (the artist's '{label}' set has no {missing[0]} yet)"
                if missing else f"something new for the artist's '{label}' set ({names})")
        themes.append({"label": label, "size": len(members), "members": [cards[i] for i in members[:6]],
                       "types": dict(types), "missing": missing, "seed": seed})
    themes.sort(key=lambda theme: -theme["size"])
    return {"count": n, "enough": True, "twins": [pair(int(i), int(j)) for i, j in twins], "rhymes": rhymes,
            "drift": drift, "themes": themes, "loners": loners}
