# Deploy Underdraw to Render

One Docker web service on [Render](https://render.com), one hosted MongoDB Atlas cluster, three API keys.
About 15 minutes, most of it waiting for the first build.

```
browser ──HTTPS──▶ Render (Docker: FastAPI + the studio) ──▶ MongoDB Atlas   (data + 1 vector index: assets, four vector paths each)
                                                         ──▶ Voyage AI       (embeddings)
                                                         ──▶ Gemini          (drafts)
                                                         ──▶ m-stash         (verifies sign-in tokens)
browser ──HTTPS──▶ m-stash (sign-up/login via mstash-embed.js; token traded for an HttpOnly cookie)
```

The image is the same one Docker Compose runs locally, and it configures itself: `python -m backend.serve`
binds Render's `$PORT` within seconds, then, in the background, builds the collections and vector indexes and
seeds the shared demo library once. `/api/ready` reports each phase ("Building search indexes…"), and the studio
shows **Warming up…** until search is ready. On Render it also trusts the TLS proxy automatically (secure
cookies). So a plain **Web Service** works as well as the Blueprint: it only needs the secrets.

---

## 1. MongoDB Atlas (5 minutes)

1. **Create a cluster** at [cloud.mongodb.com](https://cloud.mongodb.com). Underdraw creates **1 vector
   index** for assets that holds all four of each asset's Voyage vectors (whole, look, meaning, tags) plus its
   filters. That fits the free **M0** tier (3 search indexes); Flex or M10+ work too.
2. **Database Access → Add user** with *Read and write to any database* (or scope it to your
   `MONGODB_DB`). Setup also creates the search indexes, which this role allows.
3. **Network Access → Add IP.** Render's outbound addresses are listed in your service's
   **Connect → Outbound** tab once it exists. Add those (best), or `0.0.0.0/0` while you test.
4. **Connect → Drivers** and copy the `mongodb+srv://...` string. URL-encode special characters in the
   password.

## 2. Keys (2 minutes)

| Key | Where | Used for |
| --- | --- | --- |
| `VOYAGE_API_KEY` | [dash.voyageai.com](https://dash.voyageai.com) | `voyage-multimodal-3.5` embeddings (every save and search) |
| `GEMINI_API_KEY` | [aistudio.google.com](https://aistudio.google.com/apikey) | Ask AI, variations, auto-tags |
| m-stash `pk_` key | already in `render.yaml` | Accounts. Publishable, so it's safe to commit. **Never** use an `sk_` key here |

## 3. Render (3 clicks, then wait)

**Either** a Blueprint (below), **or** New → Web Service → this repo → Docker, with these environment variables:
`MONGODB_URI`, `VOYAGE_API_KEY`, `GEMINI_API_KEY`, `MSTASH_APP_KEY` (and optionally `MSTASH_APP_ID`, `MONGODB_DB`).
Everything else has safe defaults.

1. Push this repo to GitHub (or GitLab).
2. Render dashboard → **New → Blueprint** → pick the repo. Render reads [`render.yaml`](../render.yaml).
3. Fill in the three secrets it asks for: `MONGODB_URI`, `VOYAGE_API_KEY`, `GEMINI_API_KEY`. Then **Apply**.

What the Blueprint sets for you:

| Variable | Value | Why |
| --- | --- | --- |
| `MONGODB_DB` | `inkling` | Database name (the live library's, from before the rebrand; a fresh deploy can use any name) |
| `UNDERDRAW_SETUP_ON_START` | `1` | Create collections + vector indexes on boot (idempotent; keeps data) |
| `UNDERDRAW_SEED_DEMO` | `1` | Seed the shared demo library once, in the background (Voyage calls on first boot only) |
| `TRUST_PROXY` | `1` | Render terminates TLS: session cookies become `Secure`, sign-in limits use the real client IP |
| `UNDERDRAW_SERVICE_KEY` | generated | Lets in-container scripts act as a library, over loopback only |
| `MSTASH_APP_KEY`, `MSTASH_APP_ID`, `MSTASH_API` | Underdraw's m-stash app | Accounts. Swap in your own app to own the user list |
| `UNDERDRAW_AI_PER_HOUR`, `UNDERDRAW_EMBEDS_PER_HOUR` | `60`, `600` | Hourly per-member budgets for Gemini drafts and Voyage saves/searches (`0` = unlimited) |
| `SIMILAR_ASSET_MIN_SCORE` | `0.75` | How alike a new drawing must look to an existing asset before the save asks "same thing?" |

Link previews (the card in [`og.png`](../og.png)) use Render's `RENDER_EXTERNAL_URL` automatically. On a
custom domain, set `PUBLIC_URL=https://your.domain`.

**Plan:** `starter` is the default. `free` works but sleeps when idle, so the first visit takes about a minute.

## 4. First boot (about 2–4 minutes after the build)

Watch **Logs**. You should see, in order:

```
assets: collection and Voyage vector index are ready.
INFO:     Uvicorn running on http://0.0.0.0:10000
Assets added: Red Rocket, Pine Tree, Rolling Hills, City Skyline, Little Cottage
Asset 'Little Fox': 3 versions from doodle to finished. ...
Assets for Patterns: Full Moon, Pepperoni Pizza, Flying Saucer (a moon and a pizza rhyme; ...).
Demo library ready: open the studio, sign up, and tap 'Start with the demo library'.
```

Render's health check (`/health`) passes as soon as the API is up. Search becomes available once
`/api/ready` returns 200, which means every vector index is queryable.

## 5. Check it (1 minute)

```sh
curl -s https://YOUR-APP.onrender.com/health          # {"status":"ok"}
curl -s https://YOUR-APP.onrender.com/api/ready       # {"status":"ready",...}
curl -s -o /dev/null -w '%{http_code}\n' https://YOUR-APP.onrender.com/api/assets   # 401: locked without a session
```

Then open the URL, **Create account**, tap **Start with the demo library**, and follow
[the tour](TUTORIALS.md). For the full end-to-end check, open the service's **Shell** in Render and run:

```sh
python -m backend.smoke_test   # signs in through m-stash and exercises everything; billable Voyage + Gemini calls
```

---

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Deploy fails, logs say `Set MONGODB_URI and VOYAGE_API_KEY` | A secret is missing | Add it under **Environment**, then redeploy |
| Logs show `ServerSelectionTimeoutError` | Atlas is blocking Render | Add Render's outbound IPs (or `0.0.0.0/0` to test) in Atlas **Network Access** |
| `OperationFailure ... search index` / limit reached | M0 cluster already has 3 other search indexes | Remove unused indexes, or use Flex / M10+ |
| `/api/ready` says "Building search indexes" | First boot on this cluster | Wait 1-3 minutes; the studio reconnects by itself |
| `/api/ready` says "Atlas refused the index setup: ..." | M0 cluster already at its 3-index cap, or a user without index rights | Free an index slot, use Flex/M10+, or grant read/write; then redeploy (setup is idempotent) |
| `/api/ready` says "Can't reach MongoDB Atlas" | Network Access or a bad URI | Fix it in Atlas, then redeploy |
| "Start with the demo library" says there's no demo yet | The background seed hasn't finished (or failed) | Check the logs; or run `python -m backend.seed_demo` in the Shell |
| Sign-in works but you're signed straight out | The cookie isn't marked `Secure` behind the proxy | Make sure `TRUST_PROXY=1` |
| First sign-in of the day is slow | m-stash wakes from idle | The UI says so after 4 s; later sign-ins are fast |
| "Too many sign-in attempts" | 10 per 5 minutes, per address and per account | Wait a few minutes |
| "You've used this hour's 60 AI drafts" | The member's hourly budget | Wait (the message says how long), or raise `UNDERDRAW_AI_PER_HOUR` |
| A push didn't deploy | CI failed, or auto-deploy is off | Check the repo's **Actions** tab (tests, lint, Docker build) |

## Before you share it widely

- **Cost:** every save and search calls Voyage; Ask AI and auto-tags call Gemini. Each member gets an hourly
  budget (`UNDERDRAW_AI_PER_HOUR`, default 60 drafts; `UNDERDRAW_EMBEDS_PER_HOUR`, default 600 saves and searches),
  shown in their account menu. Failed calls aren't charged. Budgets reset on restart, so still set budget alerts
  with both providers.
- **Backups:** turn on Atlas backups (M10+) or scheduled exports.
- **Your own accounts:** create your own m-stash app and set `MSTASH_APP_KEY` / `MSTASH_APP_ID`, so the
  user list is yours. Add your site's origin (e.g. `https://your-domain.com`) under **Allowed browser origins**
  in the m-stash console so the page can sign in directly; other origins (like localhost) quietly fall back to
  Underdraw's server-to-server `/api/auth/*` routes.
- **Privacy:** artwork is sent to Voyage and Gemini. Say so in your terms.
