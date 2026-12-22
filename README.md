# Pulse Music API

Fast, clean multi-source music API running on **Cloudflare Workers**.

**Live:** https://pulse.talesapi.workers.dev

## Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /health` | Liveness check |
| `GET /search?q=&limit=` | Search tracks (Deezer primary, YT Music fallback) |
| `GET /suggest?q=` | Autocomplete |
| `GET /trending?limit=` | Global charts |
| `GET /track?id=` or `?q=` | Track details |
| `GET /stream?id=` | Stream audio (Deezer 30s preview or YT full via edge) |
| `GET /audio/{videoId}` | YouTube audio stream |
| `GET /lyrics?title=&artist=` | Plain + synced lyrics (LRCLIB) |
| `GET /proxy?url=` | CORS audio proxy |

## Examples

```bash
curl "https://pulse.talesapi.workers.dev/search?q=blinding+lights&limit=5"
curl "https://pulse.talesapi.workers.dev/trending"
curl "https://pulse.talesapi.workers.dev/lyrics?title=Blinding+Lights&artist=The+Weeknd"
curl "https://pulse.talesapi.workers.dev/stream?id=908604612"
```

## Deploy

```bash
# Via Cloudflare API or Wrangler
npx wrangler deploy
```

Single-file Worker (`worker.js`), no dependencies.
