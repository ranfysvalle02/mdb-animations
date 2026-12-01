# ✦ Underdraw: AI that works for your pencil

[![CI](https://github.com/ranfysvalle02/underdraw/actions/workflows/ci.yml/badge.svg)](https://github.com/ranfysvalle02/underdraw/actions/workflows/ci.yml)

> **underdraw** *n.* a preparatory drawing beneath a finished work.

**[✦ Try Underdraw live: underdraw.oblivio-company.com](https://underdraw.oblivio-company.com)**

**Your pencil makes the art. AI sparks it. Voyage finds the patterns.**

📖 **Read the stories:** [Ask the AI for a Plan, Not a Picture](blog-1.md), on how Refine helps an artist without
ever taking the pencil, and [We Built an Animation Studio in Three Days. Then We Deleted It.](blog-2.md), on
overreaching on purpose and finding the one thing worth keeping.

Underdraw is the asset brain for 2D animation (characters, props, backdrops). Its whole world is the asset: making one
(here, or in the painting app you love, then dropping the PSD in), finding it again, browsing what you've built, and
taking it into the software you already use. Three ideas:

1. **AI inspires; it never replaces.** You draw. When you ask, AI helps in four small, honest ways:
   **💡 Spark** (artist's block? one idea to draw, fitted to your canvas and your library), **✋ Reference** (a part
   you need, like *"a left fist"*, drawn in your layer's style as a **side-by-side visual sheet** beside your canvas,
   never traced over your art), **🎬 Moment** (your drawing, untouched, dropped into a scene), and **✦ Refine** (a
   *plan* of edits, *"S3 is a circle, smooth S1"*, that the studio's own geometry applies to **your** strokes).
   Everything is a preview until you keep it; AI strokes stay marked; the sparks you keep are saved with the asset.
2. **Voyage AI is the memory, and the pattern-finder.** On save, [Voyage AI](https://www.voyageai.com)
   (`voyage-multimodal-3.5`) embeds each asset **four ways**: the *whole* of it, how it *looks*, what it *means*,
   and how it's *tagged*. Search with words, a doodle, a photo, or another asset, from any perspective. Then
   **✦ Patterns** compares those stored vectors across your whole library, view against view, to show what you'd
   miss: sets with gaps, look-alikes that mean different things, one idea drawn two ways, near-twins. Zero new
   embeddings. [MongoDB Atlas Vector Search](https://www.mongodb.com/products/platform/atlas-vector-search) keeps it
   all private to you.
3. **Everything goes into the software you already use.** Layered **SVG**, **PSD**, and **OpenRaster**, transparent
   **PNG**, or a **ZIP** of all of them: named layers for Adobe Animate, Toon Boom Harmony, OpenToonz, Krita,
   Photoshop, and TVPaint, any saved version, with the authorship trail included.

## Ethos: one thing, done all the way

Underdraw does one thing: **the asset**. Not a scene editor, not a timeline, not a prompt box that hands back finished
art. The most atomic unit of an animation, made by an artist, made findable, and handed off clean.

**Clear boundaries, distinct roles.** Systems rot when one layer reaches into another's job. So each part of Underdraw
owns exactly one, and stops at its edge:

| | Owns | Never |
| --- | --- | --- |
| ✏️ **You** | the art: drawn here, or painted in your own tools and brought in layer for layer; every stroke is your hand, or your yes | — |
| ✦ **Gemini** | suggestions: sparks, references, moments, refine *plans* | draws your asset; lands anything without a yes |
| ◎ **Voyage AI** | memory: four views of every asset, and the patterns across them | decides what you see first without saying which view found it |
| ◆ **MongoDB Atlas** | the asset: one private document per asset, every version | lets a query leave your account |
| ⤓ **Your animation software** | animation | gets a flattened, unnamed picture: layers arrive named, on one shared canvas |

That last row is the Stripe lesson: master your layer and leave the rest to the tools built for it. Underdraw doesn't
try to be your timeline. Animation will come back later, rebuilt on top of great assets, not instead of them.

**One native shape.** An asset is one document: its layers and strokes (pressure, drawing order, who made each), its
four Voyage vectors, its art math, history, lineage, and the shelf of sparks the artist kept. **What's read together is
stored together**, so opening an asset is one read. Only what's opened on demand lives beside it: earlier versions, and
the sparks' pictures.

**Trust by construction, not by policy.** Every `/api` call is bound to one owner before any endpoint runs; every
query and vector index filters by that owner. Every stroke carries its provenance from the moment it's drawn, so
*how much of this is the artist's hand* is arithmetic, not a claim. Every AI step is a preview first, and lands in the
asset's audit trail, kept or skipped.

**Flow is the product.** The paper is the artist's; AI keeps to its lane. On wide screens every AI panel docks in
the **AI rail** beside the canvas (the canvas slides narrower to make room), so nothing AI shows ever covers the
drawing, and a spark you start drawing stays there as your brief. Each AI tool wears its state (a breathing dot while
it works, a green one when a result waits), so you never stop to wait. One key per tool (`I` Spark, `H` Reference,
`M` Moment, `R` Refine, `⌘S` save), and nothing else talks over the paper. On phones the panels float, and touching
the paper puts them away.

<p align="center"><img src="docs/screenshots/06-perspectives.png" alt="One query, four perspectives: a sly woodland animal finds Little Fox first in every view" width="820"></p>

---

## Create → Save → Find & browse → Export

**⤒ Bring in your work.** Drop a file anywhere (or tap **Bring in your work**): a **PSD** from Photoshop, Procreate
(Share → PSD), Clip Studio Paint, or Affinity; an **OpenRaster** file from Krita, GIMP, or MyPaint; or a PNG, JPEG, or
WebP. Every layer comes in by name, opacity, and visibility, its **pixels exactly as painted** (never traced, never
redrawn), and the file becomes an asset: named after the file (*fox_final_v3.psd* is "Fox"), typed, described, and
tagged by Gemini, embedded four ways by Voyage, searchable at once. Keep painting in your app and drop the same file
again: it's the asset's **next version**, and the layers you drew here in Underdraw stay on top. An unchanged file
changes nothing. Draw over imported layers, ask for a spark, a reference in their style, or a moment; export them
back out as PSD, ORA, SVG (pixels embedded), or PNG.

<p align="center">
  <img src="docs/screenshots/03a-drop-to-bring-in.png" alt="Drop a file anywhere: the whole window welcomes it" width="49%">
  <img src="docs/screenshots/03b-bring-in.png" alt="A painted PSD brought in: six layers, soft shading and all, exactly as painted" width="49%">
</p>

**✏️ Create an asset (or start from the 23-asset Starter pack).** Layers, pressure, shapes with fills, an eraser per
layer, **🎨 Fill & section tint** (`G` — tap closed shapes to fill them, tap a line to recolor it, or drag across a
portion of any line to tint just that section), **🌈 Chain color** (`C` or `1`–`7` mid-stroke — pause or stop to
switch colors and weld seamlessly onto the tip of your last line), a **📷 Photo sketch** converter (upload any photo
for an instant monochrome graphite underdrawing on transparent paper, or ask Gemini for a clean B&W pencil sketch),
**🪄 Magic Extract** (`W` — tap any subject on a photo, raster layer, or drawing to isolate it with Google MediaPipe
MagicTouch and lift it onto its own layer), a stamp brush made of your own art, starters (beach, mountains, a city, a
character sheet), a **23-asset pre-baked Starter pack** you can search, multi-select, and import into your library, and
Focus mode for finger and pencil. Rough is fine.

**AI & smart tools, when you ask.** Four Gemini tools sit side by side in the toolbar—Spark, Moment, and Refine are
previews you keep (Enter), compare (**👁 Hold**), retry (**↻**), or skip (Esc), while **✋ Reference** opens
side-by-side beside the canvas—plus **🪄 Magic Extract** (`W`) right in the drawing bar:

| Tool | You say | You get |
| --- | --- | --- |
| 💡 **Spark** (`I`) | nothing; it's for artist's block | One prompt to draw, a playful rule, and *why it fits* (it reads your canvas and your library, or a pattern Voyage found). **✏️ Draw it** pins it above the canvas; **✦ Sketch a start** adds a faint blue-pencil layer. |
| ✋ **Reference** (`H`) | *"a left fist"*, *"the paw from behind"* | A clean visual reference sheet in your layer's style, pinned **side-by-side** in the AI rail beside your canvas (or **Pin photo** from your device)—never traced onto your art. Keep it on the asset's Sparks shelf or try another. |
| 🎬 **Moment** | *"on a stormy pier at night"* | Your drawing in a scene. Your own pixels are pasted back over the result, so your lines are untouched; the backdrop becomes its own bottom layer, and the full-color picture is kept with the asset. |
| ✦ **Refine** (`R`) | one or more layers, and how (optional, e.g. *"make it more catlike"*) | A **preview-first studio**: nothing touches your layer until you say so. **✦ Smart Strokes** has Gemini read your numbered strokes on a coordinate grid and answer with a toggleable, step-by-step plan from a small vocabulary (`smooth`, `taper`, `line`, `curve`, `circle`, `ellipse`, `close`, `delete`, `trim`, `transform` with squash/stretch, `restyle`), never a blind redraw. **Visual Sculpt** redraws expressive shapes in your own ink—kept as vector strokes, a blue-pencil guide, or a crisp pixel layer. **Instant Polish** smooths and closes gaps locally in 0 ms. Drag the Before/After split curtain, flip to a Diff view, dial Strength, toggle individual steps, then keep it—or **Combine & refine** several layers onto a new merged layer, originals untouched. |
| 🪄 **Magic Extract** (`W`) | tap any object on a photo, raster, or drawing | Browser-side **MediaPipe Interactive Segmenter** (`MagicTouch`) highlights the object in ~20 ms—**Lift to new layer**, **Cut & lift** (extracts and removes from the source), or **Find similar** in Voyage. Works inside **Photo sketch** uploads too. |

<p align="center">
  <img src="docs/screenshots/04-spark.png" alt="AI Spark: one prompt, a rule, and why it fits the artist's library" width="49%">
  <img src="docs/screenshots/04c-reference.png" alt="AI Reference: a paw drawn in the artist's style, beside their doodle, as a preview" width="49%">
</p>
<p align="center"><img src="docs/screenshots/04d-moment.png" alt="AI Moment: the artist's doodle, untouched, on a sunny windowsill" width="620"></p>

**💾 Save: AI describes it, Voyage embeds it four ways.** Leave the name, description, or tags blank and Gemini
writes them from the picture (what you write always wins). Before a *new* asset is saved, its look is checked
against your library: *"This looks like Red Rocket (v1). Same thing?"* Every save is a new **version**; all of them
are kept, with art math (strokes, hand share, ink, palette) and an audit trail of every AI step you took or skipped.
The sparks you kept while making it (the idea, references, moments) join its **💡 Sparks** shelf, on its page.

**◎ Find it from any angle.** One query, embedded once, ranked four ways:

| View | What Voyage embedded | Finds |
| --- | --- | --- |
| ◐ **Whole** | the picture and its words, together, as one interleaved input | the best overall match |
| 👁 **Looks like** | the picture alone | shape, line, color, composition |
| 💬 **Means** | the name, type, and description alone | what it *is*, however it's drawn |
| # **Tagged** | the tags alone | the shortest summary of what it is |
| ✦ **Blended** | reciprocal rank fusion of the four | what several perspectives agree on |

The query can be **words** (*"a sly woodland animal"*: none of those words are on the fox), **your drawing** (the
canvas becomes the query), **a picture** (a photo, a scan, a reference; never stored), any **mix** of those
(*your doodle + "with whiskers"*: Voyage embeds them as one interleaved input), or **another asset**, whose own four
vectors are the query, view for view, with **no new embedding**. Every result shows its **similarity score meter** and where it ranked in each view
(`◐ 1 · 👁 3 · 💬 1 · # 2`), and every search says what it cost (*1 Voyage embedding · 4 Atlas vector searches ·
540 ms*). Filters (*✍ mostly by hand*, *has red*, type) apply to every view before ranking, and library multi-select
(hover checkboxes + `Shift+Click` range) lets you re-type, tag, bulk-delete, or clear your library. **⌘/Ctrl+K**
searches from anywhere.

<p align="center">
  <img src="docs/screenshots/08-search-by-drawing.png" alt="A rough doodle as the query, with each hit's rank in all four views" width="49%">
  <img src="docs/screenshots/09-asset-page.png" alt="An asset's page: its own vectors find look-alikes and kin, view for view" width="49%">
</p>

**✦ Browse by pattern.** The vectors every asset already has, compared across the library (no new embeddings; a few
hundred assets take well under a second):

| Pattern | How Voyage sees it | The opportunity |
| --- | --- | --- |
| 🧩 **Sets and their gaps** | k-means on the *meaning* vectors, labeled by shared tags | A set with props but no backdrop: **💡 Spark** one, seeded with the set |
| 👁 **Look alike, mean different things** | unusually close in *look*, not in *meaning* (z-scores per view) | A silhouette worth reusing, or two designs too easy to confuse |
| 💬 **One idea, drawn two ways** | close in *meaning*, not in *look* | Pick a model sheet, or keep both styles on purpose |
| ◐ **Near-twins** | nearly identical *look* or *whole* | Merge them, or keep one as a version of the other |
| 🌱 **One of a kind** | far from everything as a *whole* | Grow variations, or give it company |

<p align="center"><img src="docs/screenshots/08b-patterns.png" alt="Patterns: a rocket set with no backdrop yet, and a pizza that looks like the moon" width="620"></p>


**⤓ Export it.** From an asset's page, a library card, the studio (⌘/Ctrl+E), or the canvas before you even save:

| Format | What's in it | Opens in |
| --- | --- | --- |
| **SVG** | One `<g>` per layer (Inkscape layer markup), named, with opacity and visibility. Strokes stay editable centerline paths; pen pressure becomes runs of equal width, exactly as the studio paints them. Erasers become masks; AI strokes carry `class="ai"`. | Adobe Animate, Toon Boom Harmony, OpenToonz, Illustrator, Inkscape |
| **PSD** | One pixel layer per Underdraw layer (name, opacity, hidden), trimmed to its ink, PackBits-compressed, with a merged preview | Photoshop, Harmony, Animate, TVPaint, Clip Studio Paint, Krita, OpenToonz |
| **ORA** | OpenRaster: layer PNGs + `stack.xml` | Krita, GIMP, MyPaint |
| **PNG** | The visible drawing on transparency, full canvas or trimmed | anything |
| **ZIP** | All of the above, one transparent PNG per layer, `strokes.json` (the native layered strokes), `metadata.json` (name, tags, description, version, art math, who made which strokes, the history), and a README | your pipeline |

Sizes 1×, 2×, or 4× (up to 4000×2600). Every asset shares one 1000×650 canvas, so registration lines up across
assets. Any saved version exports exactly as it was. No AI runs here.

<p align="center"><img src="docs/screenshots/10-export.png" alt="Export: ZIP, SVG, PSD, ORA, PNG, at 1x/2x/4x, any version" width="620"></p>

---

## Every stroke has an author

- **Process**: every stroke keeps its drawing order (`seq`) and time (`ms`); AI strokes (`ai`) and starter strokes
  (`kit`) are marked at the source. **🔍 Breakdown** shows who made it (your hand, AI you accepted, placed assets,
  starter kit), layer by layer, every version (*v1 4 strokes → v2 9 → v3 19*), and the history. **✎ Watch it being
  made** replays it stroke by stroke, and **⬇ Save replay** records that as a video.
- **No black box**: **☰ › Under the hood** explains Voyage AI, MongoDB Atlas, and Gemini in plain words, with your
  own canvas as the example.
- **Your art, multiplied, no AI**: copy, paste, duplicate (⌘C, ⌘V, ⌘D), a shapes kit, and any layer or asset as a
  stamp brush. **◆ Place** an asset onto the canvas to build a line-up or a new asset from parts (saved, placed
  layers become its own strokes). **🌱 Variations** (from an asset's page): AI keeps your strokes verbatim and adds
  only what each brief needs; every variation stays linked to its original.
- **Offline**: install it (a PWA) and draw in airplane mode; your drawing is kept on this device. AI, search, and
  layered exports wait for the signal (the canvas still exports a PNG offline).

---

## Run it

Requires Docker with Compose v2 (Atlas Local needs ~2 GB RAM), a [Voyage AI](https://dash.voyageai.com) key, and a
[Gemini](https://aistudio.google.com/apikey) key. No hosted cluster needed.

```sh
cp .env.example .env          # set VOYAGE_API_KEY and GEMINI_API_KEY
docker compose up --build -d --wait --wait-timeout 900
docker compose exec -T studio python -m backend.seed_demo   # the shared demo library (billable, once)
```

Open <http://localhost:8000>, sign up, and tap **Start with the demo library** (a fox in three versions, two
rockets, a flying saucer, a moon and a pizza that rhyme, a pine, hills, a skyline, a cottage). API docs: <http://localhost:8000/docs>. Stop with
`docker compose down` (never `-v`, unless you mean to delete the library).

Compose runs the official `mongodb/mongodb-atlas-local:8.0` image, then an idempotent setup job (collections, the
vector index, a TTL index for unkept sparks, a one-time adoption of old "ideas" as assets, and a one-time re-embedding
of assets saved before they had per-view vectors), then the studio. To use a
hosted Atlas cluster instead, set `MONGODB_URI` in `.env` (Underdraw needs 1 vector index, so the free M0 tier works).
To deploy: [Render + hosted Atlas, step by step](docs/deploy-render.md). To learn the studio: [the guided tour](docs/TUTORIALS.md).

**Checks:**

```sh
.venv/bin/python -m pytest backend/tests -q            # offline: no keys, no billable calls
for f in studio.js js/*.js; do node --check "$f"; done
docker compose exec -T studio python -m backend.smoke_test   # live: billable Voyage and Gemini calls
```

The smoke test signs in through m-stash, round-trips layers, builds a throwaway set of assets, and checks perspective
search by words, sketch, picture, and asset (0 embeddings), the duplicate check, variations and lineage, version
history, Refine, Spark (plain and pattern-seeded), Reference, Moment, the sparks shelf, Patterns (0 embeddings), and
every export format; then it deletes what it made. CI runs the
offline checks, `pyflakes`, and a build of the Docker image. Refresh the screenshots with
`python docs/capture_screenshots.py --with-ai` and the link-preview card with `python docs/make_social_card.py`.

---

## How it works

```
studio (zero-build ES modules in js/, plus MediaPipe MagicTouch in browser)
  │  strokes: points + pressure + order + provenance, in layers
  ▼
FastAPI ── Gemini ............ describe & tag, Spark ideas, References, Moments, Refine plans, Photo B&W sketch, variations
  │
  ├─ Pillow ................. renders strokes exactly like the browser (previews, embeddings, PSD/ORA/PNG export, Dodge pencil filter)
  ├─ ingest.py .............. PSD/ORA in layer-for-layer + monochrome B&W graphite pencil-sketch filter
  ├─ export.py .............. SVG (vector layers), PSD (written directly), ORA, PNG, ZIP
  ├─ patterns.py ............ twins, rhymes, drift, themes & gaps, loners: numpy over stored vectors
  └─ Cinematlas ── Voyage AI . one joint vector + one vector per part (late=True), per asset
           └──── MongoDB Atlas  assets (4 vector paths, one index, owner/type/tags/hand_share/colors filters),
                                asset_versions, sparks (the AI help kept with each asset; unkept ones expire),
                                rasters (imported & Magic Extract layer pixels, once per owner by content hash)
```

- **Four vectors, one space.** [`backend/assets.py`](backend/assets.py) declares the embedding as
  `Image("image") + Text(name, type, description) + Text("tags")` with Cinematlas `late=True`: the joint vector
  (`embedding`, the *whole* view) plus one vector per part (`embedding_part0..2`: *look*, *meaning*, *tags*). They're
  all in Voyage's single multimodal space, so a query vector of any kind can be searched against any view, and an
  asset's own stored vectors can be reused as queries. One Atlas vector index covers all four paths and the filters.
- **One embedding, four searches, one blend.** `POST /api/assets/search` embeds the query once (a sketch is cropped
  to its ink, a picture flattened on white, words as-is, interleaved in that order), runs `$vectorSearch` on each
  path with the same filters, keeps each view's hits close to that view's best (scores aren't comparable across
  views), and fuses the rankings with reciprocal rank fusion (`1 / (60 + rank)`).
- **Pixels in, untouched.** [`backend/ingest.py`](backend/ingest.py) reads PSD (psd-tools) and OpenRaster, trims
  each layer to its pixels, and fits the document onto the shared 1000×650 canvas. Each layer's PNG is stored once per
  owner under its SHA-256 (`rasters`), so versions and assets share unchanged layers and a re-import is detected by
  content. A layer is strokes, pixels, or both: renderers paint the pixels first and the strokes (and erasers) on top,
  in the browser and on the server alike, and pixels resolve through an owner-bound source set per request, so no
  render can reach another library.
- **Patterns are free.** [`backend/patterns.py`](backend/patterns.py) loads the owner's stored vectors (up to 300
  assets), computes cosine similarity per view, and turns each into z-scores (raw scales differ between views), so
  *unusually close in look but not in meaning* is a comparable signal. Themes are spherical k-means on the meaning
  vectors; each theme's missing types become a Spark seed.
- **Moments keep the artist's pixels.** The canvas is sent framed 3:2, the result is cropped back, and the drawing's
  silhouette (ink, grown a little, enclosed paper filled) is whited out of the backdrop; the artist's own rendering is
  composited back on top. The backdrop alone is what the browser traces into a layer.
- **Refine is a plan you preview.** [`backend/ai.py`](backend/ai.py) `REFINE_OPS` and [`js/ai-flows.js`](js/ai-flows.js) `applyEdits` share a small edit
  vocabulary; the model (grounded on a clean canvas plus a coordinate-gridded stroke map, `thinking="medium"`) first restates a vague request as a concrete `intent` (shown as "✨ I read that as…") and inventories the drawing's parts by stroke number, then picks operations grouped into labelled steps, and the browser does the geometry live in a Before/After studio before anything is applied. **One version of every part:** a step that redraws a part lists the old strokes it `replaces` (erased only while that step is on), `trim` cuts just a portion of a shared line, and a ghost-line guard (`ghost_strokes`) erases any old stroke the new ink lies on top of—flagged so the artist can keep it. **Visual Sculpt** instead has the image model redraw the layer in place; `ingest.paper_to_rgba` lifts it to a transparent cutout (interior whites kept) to keep as vector strokes, a blue-pencil guide, or a pixel layer. Either mode can merge multiple layers into a new combined layer without modifying originals.
- **Magic Extract runs locally in the browser.** [`js/magic.js`](js/magic.js) lazy-loads MediaPipe Interactive Segmenter (`MagicTouch`) in WebAssembly/WebGL to segment any clicked subject in ~20 ms, lifting cutouts onto new raster or vector layers and persisting raster cutouts via `POST /api/rasters`.
- **Private by construction.** Every `/api` call is bound to an m-stash member before any endpoint runs; every read,
  write, and vector search carries `owner` (a filter field on every index); the session token lives only in an
  `HttpOnly`, `SameSite=Strict` cookie. Hourly budgets cap billable calls per member (`UNDERDRAW_AI_PER_HOUR`,
  `UNDERDRAW_EMBEDS_PER_HOUR`); exports, browsing, and look-alikes from stored vectors are free.

### API (the parts you'd script against)

| Endpoint | Does |
| --- | --- |
| `POST /api/assets` · `PUT /api/assets/{id}` | Save an asset (`name`, `type` character/prop/environment/fx/other, `description`, `tags`, `layers`, optional `origin`, `history`, `sparks`); each save is a new version. Blank description/tags are written by Gemini. |
| `GET /api/assets[?q=&type=&hand_min=&color=]` | Latest first, or search by words (the *whole* view), filtered by art math |
| `POST /api/assets/search` | Perspectives: any mix of `text`, `layers` (a sketch), `image` (a PNG/JPEG/WebP data URL), or `asset_id` alone; filters `type`, `hand_min`, `color`; `limit` ≤ 24. Returns `blend` (with `ranks`, `scores`, `rrf`), `views` (`whole`, `look`, `meaning`, `tags`), `query`, and `timing` (`embeddings`, `searches`, ms) |
| `GET /api/assets/{id}/similar` | The same, with the asset's own four vectors as the query (`embeddings: 0`) |
| `GET /api/assets/{id}` | Editable layers, metadata, `history`, `stats`, `family` (parent, variants, siblings), and `sparks` (its shelf) |
| `GET /api/assets/{id}/export.{svg,psd,ora,png,zip}[?scale=0.25-4&trim=&version=]` | Download an asset (any version) |
| `POST /api/export/{fmt}` | Export the canvas as it is (`name`, `layers`), unsaved |
| `GET /api/assets/{id}/versions` · `/versions/{n}/image` · `/image` | Version history with art math, and PNGs |
| `POST /api/assets/similar` | The duplicate check for an unsaved drawing (`layers`) |
| `POST /api/import` | Bring in a file (raw body, name in `X-Filename`): PSD, ORA, PNG, JPEG, WebP → `{status: new \| version \| unchanged, asset, imported}`. The same file name again makes the next version |
| `GET /api/rasters/{sha256}` · `POST /api/rasters` | Fetch or store an imported/extracted layer's transparent pixels (content-addressed PNG, private) |
| `POST /api/sketch/photo` | Convert an uploaded photo `{image, name, mode: filter\|ai, strength}` into a transparent B&W graphite pencil-sketch raster layer |
| `POST /api/sparks/idea` | AI Spark: `{title?, layers?, seed?, avoid[]}` → `{prompt, rule, why, spark_id}` |
| `POST /api/sparks/reference` · `/moment` | AI Reference `{prompt, target, layers}` → `{note, image, ink, spark_id}` (side-by-side sheet); AI Moment `{prompt, layers}` → `{note, image, backdrop, spark_id}` |
| `POST /api/sparks/sketch` · `/refine` | A blue-pencil start; a Refine plan of edits (previews) |
| `GET /api/sparks/{id}/image` · `DELETE /api/sparks/{id}` | A kept spark's picture; take it off the shelf. Kept sparks are linked on save via the asset's `sparks: [ids]` |
| `GET /api/catalog` · `POST /api/catalog/import` | Browse the 23 pre-baked layered starter assets and import one or more (`slugs[]`) into your library |
| `PATCH /api/assets/{id}` · `POST /api/assets/bulk-organize` | Update an asset's name/type/description/tags, or re-type and add tags across multiple selected assets |
| `DELETE /api/assets/{id}` · `POST /api/assets/bulk-delete` · `DELETE /api/library` | Delete one asset, delete multiple selected assets, or clear your entire private library |
| `GET /api/patterns` | Twins, rhymes, drift, themes (with `missing` types and a Spark `seed`), loners; `timing.embeddings` is always 0 |
| `POST /api/assets/{id}/variations/plan` · `/variations` | Plan, then draw, variations of an asset |

Strokes are `{color, width 1-40, points: [{x, y, pressure}] (0-1), erase?, fill?, ai?, kit?, seq?, ms?}` in layers
`{name, visible, opacity, strokes}` (≤ 12 layers, 1,000 strokes, 20,000 points, 2 MiB per request).

---

> Brand note: Underdraw is the product name. Confirm trademark and domain availability before a public launch.
