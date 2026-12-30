# Pulse + Rayven — client integration guide (for apps & agents)

**Base URL:** `https://pulse.talesapi.workers.dev`  
**Do not hard-code the test UI.** Any HTTP client works the same.

## Rules (read this first)

| When | Call | Bots? |
|------|------|--------|
| User is **typing** | `GET /suggest?q=` | **Never** |
| User **submits search** | `GET /search?q=` | **Yes** (auto if Rayven is configured) |
| Force catalog only | `GET /search?q=&bots=0` | No |
| Play 30s preview | use `track.streamUrl` in `<audio>` / player | — |
| Full file | `POST /full` with title+artist or id | Rayven |

**Never poll `/search` on every keystroke.** That used to hammer Telegram. Use `/suggest` while typing.

## 1. Typeahead (Deezer only)

```http
GET /suggest?q=sauti
```

```json
{ "ok": true, "query": "sauti", "suggestions": [ { "title": "...", "artist": "...", "id": "123" } ] }
```

On pick: either `GET /track?id=123` or show the suggestion and use `/search?q=...&bots=0`.

## 2. Search (catalog + bots when needed)

```http
GET /search?q=sauti+sol+sura+yako&limit=20
```

Optional: `bots=0` to disable Telegram. Default is bots allowed when Rayven is set.

### Response shape (stable fields)

```json
{
  "ok": true,
  "source": "mixed",
  "sources": { "deezer": 3, "telegram:@SaveZu_bot": 5 },
  "query": "...",
  "count": 8,
  "strategy": {
    "catalog": "deezer",
    "botFallback": true,
    "allowBots": true,
    "reason": "low-relevance-catalog"
  },
  "tracks": [
    {
      "id": "908604612",
      "title": "Blinding Lights",
      "artist": "The Weeknd",
      "thumbnail": "https://...",
      "streamUrl": "https://pulse.talesapi.workers.dev/stream?id=908604612",
      "fullRetrieveUrl": "https://pulse.talesapi.workers.dev/full?id=908604612",
      "source": "deezer",
      "streamable": true,
      "matchScore": 1
    },
    {
      "id": "bot:Title%7CArtist",
      "title": "Local Song",
      "artist": "Local Artist",
      "thumbnail": "https://...",
      "streamUrl": null,
      "fullRetrieveUrl": "https://pulse.talesapi.workers.dev/full?title=Local%20Song&artist=Local%20Artist",
      "source": "telegram:@SaveZu_bot",
      "streamable": false,
      "fullAvailable": true,
      "matchScore": 0.72
    }
  ]
}
```

### UI rules your app MUST follow

1. **Render every item in `tracks[]`** — including `source` starting with `telegram:@`.
2. **Thumbnail:** use `track.thumbnail` (bots may get Deezer cover enrichment).
3. **Preview button only if** `track.streamUrl` is non-null.
4. **Full / download button if** `track.fullRetrieveUrl` **or** `track.fullAvailable`.
5. Do **not** filter out tracks where `streamUrl` is null — those are bot hits.
6. Show `source` badge so users see Deezer vs Telegram.

## 3. Full audio (Rayven job)

Works for **both** Deezer ids and bot title/artist rows.

```http
POST /full
Content-Type: application/json

{ "track": { "title": "Local Song", "artist": "Local Artist" } }
```

or

```http
POST /full
{ "id": "908604612" }
```

or GET:

```http
GET /full?title=Local%20Song&artist=Local%20Artist
GET /full?id=908604612
```

### Job response

```json
{
  "ok": true,
  "source": "rayven",
  "jobId": "...",
  "status": "queued",
  "statusUrl": "https://rayven.onrender.com/api/v1/jobs/...",
  "downloadUrl": "https://rayven.onrender.com/api/v1/download/..."
}
```

Poll **`statusUrl`** (on Rayven) every 2–3s until `status` is `completed` / `done`, then open **`downloadUrl`**.

If Rayven is down, `/full` returns **503** — Pulse search/previews still work.

## 4. Health check

```http
GET /health
```

```json
{
  "ok": true,
  "version": "1.4.2",
  "rayvenConfigured": true,
  "rayvenReachable": true,
  "rayvenTelegram": "connected"
}
```

## 5. Minimal client pseudocode

```js
const BASE = "https://pulse.talesapi.workers.dev";

// typing (debounce 250–300ms)
async function onType(q) {
  const r = await fetch(`${BASE}/suggest?q=${encodeURIComponent(q)}`);
  return (await r.json()).suggestions || [];
}

// submit search
async function onSearch(q) {
  const r = await fetch(`${BASE}/search?q=${encodeURIComponent(q)}&limit=20`);
  const data = await r.json();
  return data.tracks || []; // include telegram rows
}

function renderTrack(t) {
  // ALWAYS append the row
  showRow({
    title: t.title,
    artist: t.artist,
    art: t.thumbnail,
    canPreview: !!t.streamUrl,
    canFull: !!t.fullRetrieveUrl,
    source: t.source,
  });
}

async function getFull(t) {
  const body = t.id && !String(t.id).startsWith("bot:")
    ? { id: t.id, track: { id: t.id, title: t.title, artist: t.artist } }
    : { track: { title: t.title, artist: t.artist } };
  const job = await fetch(`${BASE}/full`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then((r) => r.json());
  if (!job.ok) throw new Error(job.error || "full failed");
  // poll job.statusUrl → job.downloadUrl
  return job;
}
```

## 6. Common bugs (why “bots work but app shows nothing”)

| Bug | Fix |
|-----|-----|
| App filters `!streamUrl` | Keep rows with `fullRetrieveUrl` |
| App only calls `/search` on each keypress | Use `/suggest` while typing |
| App expects only Deezer numeric `id` | Accept `id` like `bot:...` and use title/artist for `/full` |
| App ignores `source: "telegram:@..."` | Treat as first-class results |
| App never calls `/full` | Wire download button to `POST /full` |
| Timeout ~5s on search | Allow **20–30s** when bots may run |
| CORS | Pulse already sends `Access-Control-Allow-Origin: *` |

## 7. Rayven (backend dependency)

- Service: `https://rayven.onrender.com` (or your Render URL)
- Env on Pulse Worker: `RAYVEN_BASE_URL`
- Telegram bots for **search** should **not** include `@DeezerMusicBot`
- Recommended: `TELEGRAM_BOTS=["all_music_deezer_bot","SaveZu_bot"]`

## 8. Quick curl smoke test

```bash
# typeahead — no bots
curl -s "https://pulse.talesapi.workers.dev/suggest?q=sauti" | head

# search — may include telegram rows
curl -s "https://pulse.talesapi.workers.dev/search?q=xyzzy-local-obscure-choir&limit=8"

# full job
curl -s -X POST "https://pulse.talesapi.workers.dev/full" \
  -H "Content-Type: application/json" \
  -d '{"track":{"title":"Sura Yako","artist":"Sauti Sol"}}'
```
