# Pulse Music API v1.1

Fast multi-source music API on Cloudflare Workers.

**Live:** https://pulse.talesapi.workers.dev

## The important part

Every search result now includes a **`streamUrl`** that points at *this* worker:

```
https://pulse.talesapi.workers.dev/stream?id=908604612
```

That URL returns pure `audio/mpeg` with Range support.  
Put it straight into `<audio src="...">` — the browser never redirects to Deezer.

```js
const res = await fetch("https://pulse.talesapi.workers.dev/search?q=blinding+lights");
const { tracks } = await res.json();
const audio = new Audio(tracks[0].streamUrl);
audio.play();   // plays the 30s preview immediately
```

## Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /health` | Liveness |
| `GET /search?q=&limit=` | Search (returns `streamUrl` on every track) |
| `GET /suggest?q=` | Autocomplete |
| `GET /trending?limit=` | Charts |
| `GET /track?id=` | Track details + streamUrl |
| `GET /stream?id=` | **Direct playable MP3** (30s Deezer preview) |
| `GET /play?id=` | JSON with best streamUrl for a track |
| `GET /audio/{videoId}` | Longer YouTube audio via edge relay |
| `GET /lyrics?title=&artist=` | Lyrics |

## Limits (honest)

- Full Deezer tracks require private ARL + decryption and violate ToS. We only use the official public 30-second previews.
- For longer playback, match a YouTube videoId and call `/audio/{videoId}`.

Single-file Worker, zero dependencies.
