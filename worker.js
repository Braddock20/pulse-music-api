/**
 * Pulse Music API — Cloudflare Worker
 * Fast, clean, multi-source music search + stream endpoints
 * Deployed for Braddock20 / littlespider
 */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Range, Authorization",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
  "Access-Control-Max-Age": "86400",
};

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (path === "/" || path === "/docs") return docs(url);
      if (path === "/health") return json({ ok: true, service: "pulse", version: "1.0.0", time: new Date().toISOString() });

      if (path === "/search") return handleSearch(url);
      if (path === "/suggest") return handleSuggest(url);
      if (path === "/trending") return handleTrending(url);
      if (path === "/track") return handleTrack(url);
      if (path === "/stream" || path.startsWith("/stream/")) return handleStream(url, request);
      if (path === "/audio" || path.startsWith("/audio/")) return handleAudio(url, request);
      if (path === "/lyrics") return handleLyrics(url);
      if (path === "/proxy") return handleProxy(url, request);

      return json({ error: "Not found", path }, 404);
    } catch (err) {
      console.error(err);
      return json({ error: err.message || "Internal error" }, 500);
    }
  },
};

/* ───────── helpers ───────── */

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS, ...extra },
  });
}

function text(body, status = 200, extra = {}) {
  return new Response(body, { status, headers: { ...CORS, ...extra } });
}

async function fetchJson(u, opts = {}) {
  const r = await fetch(u, {
    ...opts,
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; PulseMusic/1.0)",
      Accept: "application/json",
      ...(opts.headers || {}),
    },
  });
  if (!r.ok) throw new Error(`Upstream ${r.status}`);
  return r.json();
}

/* ───────── SEARCH (Deezer public + fallback) ───────── */

async function handleSearch(url) {
  const q = (url.searchParams.get("q") || "").trim();
  const limit = Math.min(parseInt(url.searchParams.get("limit") || "20", 10) || 20, 50);
  if (!q) return json({ error: "Missing q" }, 400);

  // Primary: Deezer public search (reliable, has previews)
  try {
    const data = await fetchJson(
      "https://api.deezer.com/search?q=" + encodeURIComponent(q) + "&limit=" + limit
    );
    const tracks = (data.data || []).map(normalizeDeezer).filter(Boolean);
    return json({
      ok: true,
      source: "deezer",
      query: q,
      count: tracks.length,
      tracks: tracks,
    });
  } catch (e) {
    console.error("Deezer search failed", String(e && e.message || e));
  }

  // Fallback: YouTube Music via storytune
  try {
    const yt = await fetchJson(
      "https://music.gemi.name.ng/api/search?q=" + encodeURIComponent(q) + "&limit=" + limit
    );
    const tracks = (yt.results || []).map(function(t) {
      return {
        id: t.videoId || t.id,
        title: t.title || "",
        artist: t.artist || t.channel || "",
        album: t.album || "",
        duration: t.durationSeconds || null,
        durationText: t.duration || "",
        thumbnail: t.thumbnail || null,
        preview: null,
        source: "youtube-music",
        url: t.url || ("https://music.youtube.com/watch?v=" + (t.videoId || t.id)),
        streamable: true,
      };
    });
    return json({ ok: true, source: "youtube-music", query: q, count: tracks.length, tracks: tracks });
  } catch (e) {
    console.error("YT Music search failed", String(e && e.message || e));
  }

  return json({ ok: false, error: "All search sources failed", query: q }, 502);
}

function normalizeDeezer(t) {
  if (!t) return null;
  const artist = (t.artist && t.artist.name) ? t.artist.name : (typeof t.artist === "string" ? t.artist : "");
  const album = (t.album && t.album.title) ? t.album.title : (typeof t.album === "string" ? t.album : "");
  const thumb = (t.album && (t.album.cover_medium || t.album.cover)) || t.thumbnail || null;
  return {
    id: String(t.id || ""),
    title: t.title || "",
    artist,
    album,
    duration: t.duration || null,
    durationText: formatDuration(t.duration),
    explicit: !!(t.explicit_lyrics || t.explicit),
    thumbnail: thumb,
    preview: t.preview || null,
    source: "deezer",
    url: t.link || t.url || null,
    streamable: !!t.preview,
  };
}

function formatDuration(sec) {
  if (!sec && sec !== 0) return "";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/* ───────── SUGGEST ───────── */

async function handleSuggest(url) {
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return json({ suggestions: [] });
  try {
    const data = await fetchJson(
      `https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=8`
    );
    const suggestions = (data.data || []).map((t) => ({
      title: t.title,
      artist: t.artist?.name,
      id: String(t.id),
    }));
    return json({ ok: true, query: q, suggestions });
  } catch {
    return json({ ok: true, query: q, suggestions: [] });
  }
}

/* ───────── TRENDING ───────── */

async function handleTrending(url) {
  const limit = Math.min(parseInt(url.searchParams.get("limit") || "25", 10), 50);
  try {
    const data = await fetchJson(`https://api.deezer.com/chart/0/tracks?limit=${limit}`);
    const tracks = (data.data || []).map(normalizeDeezer);
    return json({ ok: true, source: "deezer-charts", count: tracks.length, tracks });
  } catch (e) {
    return json({ ok: false, error: e.message }, 502);
  }
}

/* ───────── TRACK DETAIL ───────── */

async function handleTrack(url) {
  const id = url.searchParams.get("id");
  const q = url.searchParams.get("q");
  if (id) {
    try {
      const t = await fetchJson(`https://api.deezer.com/track/${id}`);
      return json({ ok: true, track: normalizeDeezer(t) });
    } catch (e) {
      return json({ ok: false, error: e.message }, 404);
    }
  }
  if (q) {
    const searchUrl = new URL(url);
    searchUrl.searchParams.set("limit", "1");
    const res = await handleSearch(searchUrl);
    const body = await res.json();
    if (body.tracks?.[0]) return json({ ok: true, track: body.tracks[0] });
    return json({ ok: false, error: "Not found" }, 404);
  }
  return json({ error: "Provide id or q" }, 400);
}

/* ───────── STREAM / AUDIO ───────── */
/* For Deezer we can only reliably give the 30s preview.
   For full streams we proxy through yt-edge-api or storytune when a YouTube id is present. */

async function handleStream(url, request) {
  // /stream?id=deezerId  or /stream?videoId=xxx  or /stream/xxx
  let id = url.searchParams.get("id") || url.searchParams.get("videoId");
  if (!id && url.pathname.includes("/stream/")) {
    id = url.pathname.split("/stream/")[1]?.split("?")[0];
  }
  if (!id) return json({ error: "Missing id or videoId" }, 400);

  // If it looks like a YouTube video id (11 chars, alphanumeric)
  if (/^[a-zA-Z0-9_-]{11}$/.test(id)) {
    return proxyYtAudio(id, request);
  }

  // Deezer track → return preview as stream
  try {
    const t = await fetchJson(`https://api.deezer.com/track/${id}`);
    if (!t.preview) return json({ error: "No preview available" }, 404);
    // Redirect or proxy the preview
    const audioRes = await fetch(t.preview, {
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    const headers = new Headers(CORS);
    headers.set("Content-Type", audioRes.headers.get("Content-Type") || "audio/mpeg");
    headers.set("Cache-Control", "public, max-age=3600");
    if (audioRes.headers.get("Content-Length")) {
      headers.set("Content-Length", audioRes.headers.get("Content-Length"));
    }
    headers.set("Accept-Ranges", "bytes");
    return new Response(audioRes.body, { status: 200, headers });
  } catch (e) {
    return json({ error: e.message }, 502);
  }
}

async function handleAudio(url, request) {
  // Alias for stream, prefers YouTube style
  let id = url.searchParams.get("id") || url.searchParams.get("videoId");
  if (!id && url.pathname.includes("/audio/")) {
    id = url.pathname.split("/audio/")[1]?.split("?")[0];
  }
  if (!id) return json({ error: "Missing id" }, 400);
  return proxyYtAudio(id, request);
}

async function proxyYtAudio(videoId, request) {
  // Prefer existing yt-edge-api on same account
  const edgeUrl = `https://yt-edge-api.talesapi.workers.dev/stream?url=https://www.youtube.com/watch?v=${videoId}&type=audio`;
  try {
    const range = request.headers.get("Range");
    const headers = { "User-Agent": "Mozilla/5.0" };
    if (range) headers["Range"] = range;

    const res = await fetch(edgeUrl, { headers });
    if (res.ok || res.status === 206) {
      const out = new Headers(CORS);
      for (const h of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"]) {
        if (res.headers.get(h)) out.set(h, res.headers.get(h));
      }
      out.set("Cache-Control", "public, max-age=1800");
      return new Response(res.body, { status: res.status, headers: out });
    }
  } catch (e) {
    console.error("yt-edge stream failed", e);
  }

  // Fallback: storytune audio endpoint
  try {
    const stUrl = `https://music.gemi.name.ng/api/audio/${videoId}`;
    const range = request.headers.get("Range");
    const headers = { "User-Agent": "Mozilla/5.0" };
    if (range) headers["Range"] = range;
    const res = await fetch(stUrl, { headers });
    if (res.ok || res.status === 206) {
      const out = new Headers(CORS);
      for (const h of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"]) {
        if (res.headers.get(h)) out.set(h, res.headers.get(h));
      }
      return new Response(res.body, { status: res.status, headers: out });
    }
  } catch (e) {
    console.error("storytune audio failed", e);
  }

  return json({
    error: "Could not resolve audio stream",
    videoId,
    hint: "Try /track?id= or /search first, then use a YouTube videoId with /stream?videoId=",
  }, 502);
}

/* ───────── LYRICS (LRCLIB) ───────── */

async function handleLyrics(url) {
  const title = url.searchParams.get("title") || url.searchParams.get("q");
  const artist = url.searchParams.get("artist") || "";
  if (!title) return json({ error: "Missing title" }, 400);

  try {
    const qs = new URLSearchParams({ track_name: title, artist_name: artist });
    const data = await fetchJson(`https://lrclib.net/api/search?${qs}`);
    if (!Array.isArray(data) || !data.length) {
      return json({ ok: false, lyrics: null, message: "No lyrics found" });
    }
    const best = data[0];
    return json({
      ok: true,
      title: best.trackName,
      artist: best.artistName,
      album: best.albumName,
      duration: best.duration,
      plain: best.plainLyrics,
      synced: best.syncedLyrics,
      source: "lrclib",
    });
  } catch (e) {
    return json({ ok: false, error: e.message }, 502);
  }
}

/* ───────── GENERIC PROXY (CORS helper) ───────── */

async function handleProxy(url, request) {
  const target = url.searchParams.get("url");
  if (!target) return json({ error: "Missing url" }, 400);
  try {
    const u = new URL(target);
    if (!["http:", "https:"].includes(u.protocol)) {
      return json({ error: "Invalid protocol" }, 400);
    }
    const range = request.headers.get("Range");
    const headers = { "User-Agent": "Mozilla/5.0 (compatible; PulseMusic/1.0)" };
    if (range) headers["Range"] = range;
    const res = await fetch(target, { headers });
    const out = new Headers(CORS);
    for (const h of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Cache-Control"]) {
      if (res.headers.get(h)) out.set(h, res.headers.get(h));
    }
    return new Response(res.body, { status: res.status, headers: out });
  } catch (e) {
    return json({ error: e.message }, 502);
  }
}

/* ───────── DOCS ───────── */

function docs(url) {
  const base = url.origin;
  const body = `# Pulse Music API

Fast multi-source music API on Cloudflare Workers.

## Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | /health | Liveness |
| GET | /search?q=&limit= | Search tracks (Deezer + YT Music fallback) |
| GET | /suggest?q= | Autocomplete suggestions |
| GET | /trending?limit= | Global charts |
| GET | /track?id= or ?q= | Single track details |
| GET | /stream?id= or /stream/{id} | Stream audio (Deezer preview or YT full) |
| GET | /audio/{videoId} | YouTube audio stream |
| GET | /lyrics?title=&artist= | Synced + plain lyrics |
| GET | /proxy?url= | CORS proxy for any audio URL |

## Examples

\`\`\`
${base}/search?q=blinding+lights&limit=5
${base}/trending
${base}/track?id=908604612
${base}/stream?id=908604612
${base}/audio/4NRXx6U8ABQ
${base}/lyrics?title=Blinding+Lights&artist=The+Weeknd
\`\`\`

## Notes

- Deezer results include 30-second previews (reliable).
- Pass a YouTube videoId to /stream or /audio for longer streams (via edge relay).
- All responses include CORS headers.
- Free Cloudflare Worker — edge-fast worldwide.
`;
  return text(body, 200, { "Content-Type": "text/plain; charset=utf-8" });
}
