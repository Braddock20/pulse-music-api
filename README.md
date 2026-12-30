**Client / agent integration:** see [INTEGRATION.md](./INTEGRATION.md) — works for any app, not only the test UI.

# Pulse Music API v1.2

Fast multi-source music API on Cloudflare Workers.

**Live:** https://pulse.talesapi.workers.dev  
**Test UI:** open the root URL in a browser — Apple-style search, 30s play, and full-track job panel.

## What it does

| Need | Endpoint | Notes |
|------|----------|--------|
| Instant 30s preview | `streamUrl` on every track → `/stream?id=` | Pure `audio/mpeg`, Range support, no Deezer redirects |
| Search / charts / suggest | `/search`, `/trending`, `/suggest` | Deezer first, YouTube Music fallback |
| Longer YouTube audio | `/audio/{videoId}` | Edge relay |
| **Full track** | `/full?id=` or `POST /full` | Optional — proxies start job to **Rayven** (Telegram full-audio). Requires `RAYVEN_BASE_URL` |

## Loose coupling with Rayven

- **Pulse** = edge search + previews. Always works alone.
- **Rayven** = full-audio retrieval only (Telegram bots + session strings in env).
- Set Worker secret `RAYVEN_BASE_URL` = your Rayven base (e.g. `https://auren-xxx.onrender.com`).
- When set, every track gains `fullRetrieveUrl`. Client starts the job via Pulse; status/download stay on Rayven so a Rayven outage does not take Pulse down (and vice versa).

```bash
# Start full retrieval
curl -X POST https://pulse.talesapi.workers.dev/full \
  -H 'Content-Type: application/json' \
  -d '{"track":{"title":"Wishing Well","artist":"Juice WRLD"}}'
# → { statusUrl, downloadUrl, jobId }  — poll statusUrl on Rayven
```

## Env / secrets (Cloudflare Worker)

| Name | Required | Purpose |
|------|----------|---------|
| `RAYVEN_BASE_URL` | no | Base URL of the Rayven Node service. Omit = previews only. |

## Rayven side (full audio)

Deploy [Rayven](https://github.com/Braddock20/Rayven) on Render (or any Node host).  
Sessions are **manual env input only** (no Neon / DB):

```
TELEGRAM_API_ID=...
TELEGRAM_API_HASH=...
TELEGRAM_SESSION=<string from scripts/login.js>
# optional extra accounts:
TELEGRAM_SESSIONS=["session2","session3"]
TELEGRAM_BOTS=["all_music_deezer_bot","SaveZu_bot","DeezerMusicBot"]
```

Generate a session locally:

```bash
cd Rayven && npm i && node scripts/login.js
# paste the printed string into TELEGRAM_SESSION
```

## Frontend

```js
const res = await fetch("https://pulse.talesapi.workers.dev/search?q=blinding+lights");
const { tracks } = await res.json();
new Audio(tracks[0].streamUrl).play();   // 30s preview immediately

if (tracks[0].fullRetrieveUrl) {
  const job = await fetch(tracks[0].fullRetrieveUrl, { method: "POST" }).then(r => r.json());
  // poll job.statusUrl until status === "completed", then use job.downloadUrl
}
```

## Limits

- Official Deezer 30s previews only for instant play (full Deezer decryption is out of scope / ToS).
- Full files come from Rayven’s Telegram bot pipeline; rate limits and bot availability apply.
- Pulse and Rayven fail independently.
