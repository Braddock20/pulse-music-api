/**
 * Pulse Music API v1.2 — Cloudflare Worker
 * Fast multi-source search + direct playable stream URLs (no Deezer redirects).
 * 30s Deezer previews are proxied as pure audio/mpeg with Range support.
 * Longer / full tracks: optional Rayven backend (Telegram full-audio) via RAYVEN_BASE_URL.
 * Pulse and Rayven are loosely coupled — if Rayven is down, previews still work.
 */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Range, Authorization",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, X-Pulse-Source, X-Pulse-Duration",
  "Access-Control-Max-Age": "86400",
};

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const rayvenBase = (env && env.RAYVEN_BASE_URL) ? String(env.RAYVEN_BASE_URL).replace(/\/+$/, "") : "";

    try {
      if (path === "/" || path === "/docs") return docs(url, rayvenBase);
      if (path === "/health") {
        return json({
          ok: true,
          service: "pulse",
          version: "1.2.0",
          time: new Date().toISOString(),
          rayvenConfigured: !!rayvenBase,
          note: "streamUrl = 30s preview on this worker. full tracks via /full when RAYVEN_BASE_URL is set.",
        });
      }

      if (path === "/search") return handleSearch(url, rayvenBase);
      if (path === "/suggest") return handleSuggest(url);
      if (path === "/trending") return handleTrending(url, rayvenBase);
      if (path === "/track") return handleTrack(url, rayvenBase);
      if (path === "/stream" || path.startsWith("/stream/")) return handleStream(url, request);
      if (path === "/play" || path.startsWith("/play/")) return handlePlay(url, request, rayvenBase);
      if (path === "/audio" || path.startsWith("/audio/")) return handleAudio(url, request);
      if (path === "/full" || path.startsWith("/full/")) return handleFull(url, request, rayvenBase);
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
      "User-Agent": "Mozilla/5.0 (compatible; PulseMusic/1.1)",
      Accept: "application/json",
      ...(opts.headers || {}),
    },
  });
  if (!r.ok) throw new Error("Upstream " + r.status);
  return r.json();
}

function formatDuration(sec) {
  if (sec == null || isNaN(sec)) return "";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return m + ":" + String(s).padStart(2, "0");
}

function normalizeDeezer(t, origin, rayvenBase) {
  if (!t) return null;
  const artist = (t.artist && t.artist.name) ? t.artist.name : (typeof t.artist === "string" ? t.artist : "");
  const album = (t.album && t.album.title) ? t.album.title : (typeof t.album === "string" ? t.album : "");
  const thumb = (t.album && (t.album.cover_medium || t.album.cover)) || t.thumbnail || null;
  const id = String(t.id || "");
  const hasPreview = !!t.preview;

  // streamUrl always points at OUR worker so the browser never leaves to Deezer
  const streamUrl = hasPreview && origin
    ? origin + "/stream?id=" + id
    : null;

  // Optional full-track retrieval via Rayven (Telegram). Only present when configured.
  // Client POSTs to /full or uses fullRetrieveUrl; Rayven does the long-running pull independently.
  const fullRetrieveUrl = rayvenBase && origin
    ? origin + "/full?id=" + encodeURIComponent(id)
    : null;

  return {
    id,
    title: t.title || "",
    artist,
    album,
    duration: t.duration || null,
    durationText: formatDuration(t.duration),
    explicit: !!(t.explicit_lyrics || t.explicit),
    thumbnail: thumb,
    preview: t.preview || null,          // raw Deezer CDN (may work, but prefer streamUrl)
    streamUrl,                           // <-- use this in <audio src="..."> for 30s preview
    fullRetrieveUrl,                     // start full-audio job on Rayven (null if not configured)
    source: "deezer",
    url: t.link || t.url || null,
    streamable: hasPreview,
  };
}

/* ───────── SEARCH ───────── */

async function handleSearch(url, rayvenBase) {
  const q = (url.searchParams.get("q") || "").trim();
  const limit = Math.min(parseInt(url.searchParams.get("limit") || "20", 10) || 20, 50);
  if (!q) return json({ error: "Missing q" }, 400);

  const origin = url.origin;

  try {
    const data = await fetchJson(
      "https://api.deezer.com/search?q=" + encodeURIComponent(q) + "&limit=" + limit
    );
    const tracks = (data.data || []).map(function (t) {
      return normalizeDeezer(t, origin, rayvenBase);
    }).filter(Boolean);

    return json({
      ok: true,
      source: "deezer",
      query: q,
      count: tracks.length,
      tracks,
      note: "Use track.streamUrl in <audio src>. It proxies a clean 30s MP3 from this worker.",
    });
  } catch (e) {
    console.error("Deezer search failed", String(e && e.message || e));
  }

  // Fallback: YouTube Music via storytune
  try {
    const yt = await fetchJson(
      "https://music.gemi.name.ng/api/search?q=" + encodeURIComponent(q) + "&limit=" + limit
    );
    const tracks = (yt.results || []).map(function (t) {
      const vid = t.videoId || t.id;
      return {
        id: vid,
        title: t.title || "",
        artist: t.artist || t.channel || "",
        album: t.album || "",
        duration: t.durationSeconds || null,
        durationText: t.duration || "",
        thumbnail: t.thumbnail || null,
        preview: null,
        streamUrl: origin + "/audio/" + vid,
        source: "youtube-music",
        url: t.url || ("https://music.youtube.com/watch?v=" + vid),
        streamable: true,
      };
    });
    return json({ ok: true, source: "youtube-music", query: q, count: tracks.length, tracks });
  } catch (e) {
    console.error("YT Music search failed", String(e && e.message || e));
  }

  return json({ ok: false, error: "All search sources failed", query: q }, 502);
}

/* ───────── SUGGEST ───────── */

async function handleSuggest(url) {
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return json({ suggestions: [] });
  try {
    const data = await fetchJson(
      "https://api.deezer.com/search?q=" + encodeURIComponent(q) + "&limit=8"
    );
    const suggestions = (data.data || []).map(function (t) {
      return { title: t.title, artist: t.artist && t.artist.name, id: String(t.id) };
    });
    return json({ ok: true, query: q, suggestions });
  } catch {
    return json({ ok: true, query: q, suggestions: [] });
  }
}

/* ───────── TRENDING ───────── */

async function handleTrending(url, rayvenBase) {
  const limit = Math.min(parseInt(url.searchParams.get("limit") || "25", 10) || 25, 50);
  const origin = url.origin;
  try {
    const data = await fetchJson("https://api.deezer.com/chart/0/tracks?limit=" + limit);
    const tracks = (data.data || []).map(function (t) {
      return normalizeDeezer(t, origin, rayvenBase);
    }).filter(Boolean);
    return json({ ok: true, source: "deezer-charts", count: tracks.length, tracks });
  } catch (e) {
    return json({ ok: false, error: e.message }, 502);
  }
}

/* ───────── TRACK DETAIL ───────── */

async function handleTrack(url, rayvenBase) {
  const id = url.searchParams.get("id");
  const q = url.searchParams.get("q");
  const origin = url.origin;

  if (id) {
    try {
      const t = await fetchJson("https://api.deezer.com/track/" + id);
      return json({ ok: true, track: normalizeDeezer(t, origin, rayvenBase) });
    } catch (e) {
      return json({ ok: false, error: e.message }, 404);
    }
  }
  if (q) {
    const searchUrl = new URL(url);
    searchUrl.searchParams.set("limit", "1");
    const res = await handleSearch(searchUrl, rayvenBase);
    const body = await res.json();
    if (body.tracks && body.tracks[0]) return json({ ok: true, track: body.tracks[0] });
    return json({ ok: false, error: "Not found" }, 404);
  }
  return json({ error: "Provide id or q" }, 400);
}

/* ───────── STREAM (core upgrade) ───────── */
/**
 * Proxies the official Deezer 30s preview as pure audio/mpeg.
 * Supports Range requests so HTML5 audio can seek.
 * Never redirects the browser to deezer.com.
 */

async function handleStream(url, request) {
  let id = url.searchParams.get("id") || url.searchParams.get("videoId");
  if (!id && url.pathname.includes("/stream/")) {
    id = url.pathname.split("/stream/")[1];
    if (id) id = id.split("?")[0];
  }
  if (!id) return json({ error: "Missing id" }, 400);

  // YouTube-style id → full audio path
  if (/^[a-zA-Z0-9_-]{11}$/.test(id)) {
    return proxyYtAudio(id, request);
  }

  // Deezer numeric id → 30s preview proxy
  try {
    const t = await fetchJson("https://api.deezer.com/track/" + id);
    if (!t.preview) {
      return json({ error: "No preview available for this track", id }, 404);
    }

    const range = request.headers.get("Range");
    const headers = {
      "User-Agent": "Mozilla/5.0 (compatible; PulseMusic/1.1)",
      Accept: "*/*",
    };
    if (range) headers["Range"] = range;

    const audioRes = await fetch(t.preview, { headers });

    if (!audioRes.ok && audioRes.status !== 206) {
      return json({ error: "Upstream audio failed", status: audioRes.status }, 502);
    }

    const out = new Headers(CORS);
    out.set("Content-Type", audioRes.headers.get("Content-Type") || "audio/mpeg");
    out.set("Cache-Control", "public, max-age=3600, immutable");
    out.set("Accept-Ranges", "bytes");
    out.set("X-Pulse-Source", "deezer-preview");
    if (t.duration) out.set("X-Pulse-Duration", String(t.duration));

    const cl = audioRes.headers.get("Content-Length");
    if (cl) out.set("Content-Length", cl);
    const cr = audioRes.headers.get("Content-Range");
    if (cr) out.set("Content-Range", cr);

    return new Response(audioRes.body, {
      status: audioRes.status,
      headers: out,
    });
  } catch (e) {
    return json({ error: e.message || "Stream failed" }, 502);
  }
}

/* ───────── PLAY (smart resolve) ───────── */
/**
 * Returns JSON with the best available streamUrl for a track.
 * Prefer Deezer preview (fast, reliable). Optionally try YT match later.
 */

async function handlePlay(url, request, rayvenBase) {
  const id = url.searchParams.get("id");
  const q = url.searchParams.get("q");
  const origin = url.origin;

  if (!id && !q) return json({ error: "Provide id or q" }, 400);

  let track = null;
  if (id) {
    try {
      const t = await fetchJson("https://api.deezer.com/track/" + id);
      track = normalizeDeezer(t, origin, rayvenBase);
    } catch (e) {
      return json({ ok: false, error: e.message }, 404);
    }
  } else {
    const searchUrl = new URL(url);
    searchUrl.searchParams.set("limit", "1");
    const res = await handleSearch(searchUrl, rayvenBase);
    const body = await res.json();
    track = body.tracks && body.tracks[0];
  }

  if (!track) return json({ ok: false, error: "Track not found" }, 404);

  return json({
    ok: true,
    track,
    play: {
      // Primary: our proxied 30s MP3 — always works in <audio>
      streamUrl: track.streamUrl,
      // Raw preview (same audio, but external host)
      previewUrl: track.preview,
      // Full track via Rayven (Telegram) when configured — async job
      fullRetrieveUrl: track.fullRetrieveUrl || null,
      type: track.fullRetrieveUrl ? "preview-or-full" : "preview-30s",
      contentType: "audio/mpeg",
    },
  });
}

/* ───────── AUDIO (YouTube full) ───────── */

async function handleAudio(url, request) {
  let id = url.searchParams.get("id") || url.searchParams.get("videoId");
  if (!id && url.pathname.includes("/audio/")) {
    id = url.pathname.split("/audio/")[1];
    if (id) id = id.split("?")[0];
  }
  if (!id) return json({ error: "Missing id" }, 400);
  return proxyYtAudio(id, request);
}

async function proxyYtAudio(videoId, request) {
  const candidates = [
    "https://yt-edge-api.talesapi.workers.dev/stream?url=https://www.youtube.com/watch?v=" + videoId + "&type=audio",
    "https://music.gemi.name.ng/api/audio/" + videoId,
  ];

  const range = request.headers.get("Range");
  const headers = { "User-Agent": "Mozilla/5.0 (compatible; PulseMusic/1.1)" };
  if (range) headers["Range"] = range;

  for (const edgeUrl of candidates) {
    try {
      const res = await fetch(edgeUrl, { headers });
      if (res.ok || res.status === 206) {
        const out = new Headers(CORS);
        for (const h of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"]) {
          if (res.headers.get(h)) out.set(h, res.headers.get(h));
        }
        out.set("Cache-Control", "public, max-age=1800");
        out.set("X-Pulse-Source", "youtube-edge");
        return new Response(res.body, { status: res.status, headers: out });
      }
    } catch (e) {
      console.error("YT edge failed", edgeUrl, String(e && e.message || e));
    }
  }

  return json({
    error: "Could not resolve longer audio stream",
    videoId,
    hint: "Use /stream?id=<deezerId> for the reliable 30s preview, or ensure yt-edge-api is healthy",
  }, 502);
}

/* ───────── FULL (Rayven full-audio bridge) ───────── */
/**
 * Starts a full-track retrieval on Rayven (Telegram music bots).
 * Pulse only brokers the request — the long-running job lives entirely on Rayven.
 * If RAYVEN_BASE_URL is unset or Rayven is unreachable, returns 503 without
 * affecting preview / search endpoints.
 *
 * GET  /full?id=<deezerId>
 * GET  /full?title=...&artist=...
 * POST /full  JSON body: { id } or { track: { title, artist, id? } } or { q }
 *
 * Response includes Rayven job statusUrl + downloadUrl so the client polls
 * Rayven directly (isolation: Rayven can restart without Pulse holding state).
 */

async function handleFull(url, request, rayvenBase) {
  if (!rayvenBase) {
    return json({
      ok: false,
      error: "Full tracks not configured",
      hint: "Set RAYVEN_BASE_URL (e.g. https://your-rayven.onrender.com) on this Worker. Previews still work via /stream.",
    }, 503);
  }

  let id = url.searchParams.get("id") || "";
  let title = url.searchParams.get("title") || "";
  let artist = url.searchParams.get("artist") || "";
  let q = url.searchParams.get("q") || "";

  if (request.method === "POST") {
    try {
      const body = await request.json();
      if (body) {
        id = id || String(body.id || body.trackId || (body.track && body.track.id) || "");
        title = title || String((body.track && body.track.title) || body.title || "");
        artist = artist || String((body.track && body.track.artist) || body.artist || "");
        q = q || String(body.q || body.query || "");
      }
    } catch (_) { /* ignore bad JSON */ }
  }

  // Path form: /full/<id>
  if (!id && url.pathname.includes("/full/")) {
    id = url.pathname.split("/full/")[1] || "";
    if (id) id = id.split("?")[0];
  }

  id = String(id || "").trim();
  title = String(title || "").trim();
  artist = String(artist || "").trim();
  q = String(q || "").trim();

  if (!id && !title && !q) {
    return json({ error: "Provide id, title+artist, or q" }, 400);
  }

  // Build Rayven payload (Rayven accepts trackId, structured track, or query)
  const payload = {};
  if (id) {
    payload.trackId = id;
    // Also pass structured fields when we have them so Rayven can match better
    if (title || artist) {
      payload.track = { id: id, title: title || undefined, artist: artist || undefined };
    }
  } else if (title || artist) {
    payload.track = { title: title || undefined, artist: artist || undefined };
  } else {
    payload.query = q;
  }

  try {
    const res = await fetch(rayvenBase + "/api/v1/retrieve", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "PulseMusic/1.2 (full-bridge)",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
    });

    const textBody = await res.text();
    let data;
    try {
      data = JSON.parse(textBody);
    } catch {
      return json({
        ok: false,
        error: "Rayven returned non-JSON",
        status: res.status,
        body: textBody.slice(0, 200),
      }, 502);
    }

    if (!res.ok) {
      return json({
        ok: false,
        error: data.error || data.message || "Rayven retrieve failed",
        status: res.status,
        rayven: data,
      }, res.status >= 500 ? 502 : res.status);
    }

    // Pass through Rayven job URLs so the client talks to Rayven for status/download.
    // This keeps the long-lived job state off the Worker and isolates failures.
    return json({
      ok: true,
      source: "rayven",
      jobId: data.id || data.jobId,
      status: data.status || "queued",
      statusUrl: data.statusUrl,
      downloadUrl: data.downloadUrl,
      track: data.track || payload.track || { id, title, artist },
      note: "Poll statusUrl on Rayven. When completed, use downloadUrl for the full audio file. Pulse only started the job.",
    });
  } catch (e) {
    return json({
      ok: false,
      error: "Rayven unreachable: " + (e.message || String(e)),
      hint: "Pulse previews still work. Check RAYVEN_BASE_URL and that the Rayven service is up.",
    }, 503);
  }
}

/* ───────── LYRICS ───────── */

async function handleLyrics(url) {
  const title = url.searchParams.get("title") || url.searchParams.get("q");
  const artist = url.searchParams.get("artist") || "";
  if (!title) return json({ error: "Missing title" }, 400);

  try {
    const qs = new URLSearchParams({ track_name: title, artist_name: artist });
    const data = await fetchJson("https://lrclib.net/api/search?" + qs);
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

/* ───────── PROXY ───────── */

async function handleProxy(url, request) {
  const target = url.searchParams.get("url");
  if (!target) return json({ error: "Missing url" }, 400);
  try {
    const u = new URL(target);
    if (!["http:", "https:"].includes(u.protocol)) {
      return json({ error: "Invalid protocol" }, 400);
    }
    const range = request.headers.get("Range");
    const headers = { "User-Agent": "Mozilla/5.0 (compatible; PulseMusic/1.1)" };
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

function docs(url, rayvenBase) {
  const base = url.origin;
  const body = `# Pulse Music API v1.2

Fast multi-source music API. Direct playable MP3 URLs — no Deezer redirects.
Optional full-track retrieval via Rayven (Telegram) when RAYVEN_BASE_URL is set.

## Critical for players

Every search/track result includes:

  streamUrl        →  ${base}/stream?id=TRACK_ID   (30s preview, always available)
  fullRetrieveUrl  →  ${base}/full?id=TRACK_ID     (full audio job via Rayven, if configured)

Put streamUrl straight into <audio src="...">. Pure audio/mpeg with Range support.

## Endpoints

GET  /health
GET  /search?q=&limit=
GET  /suggest?q=
GET  /trending?limit=
GET  /track?id=  or  /track?q=
GET  /stream?id=              ← direct playable 30s MP3 (Deezer preview)
GET  /play?id=                ← JSON with best streamUrl (+ fullRetrieveUrl when set)
GET  /audio/{videoId}         ← longer YouTube audio via edge relay
GET|POST /full?id=            ← start full-audio job on Rayven (requires RAYVEN_BASE_URL)
GET  /lyrics?title=&artist=
GET  /proxy?url=

## Full tracks (Rayven bridge)

Rayven is a separate Node service that pulls full audio via Telegram music bots.
Pulse only starts the job; the client polls Rayven's statusUrl / downloadUrl.
If Rayven is down or not configured, Pulse search + 30s streams still work.

  curl -X POST ${base}/full -H 'Content-Type: application/json' \
    -d '{"track":{"title":"Wishing Well","artist":"Juice WRLD"}}'

Rayven configured: ${rayvenBase ? "yes — " + rayvenBase : "no (set RAYVEN_BASE_URL secret on the Worker)"}

## Frontend example

const res = await fetch("${base}/search?q=blinding+lights&limit=5");
const { tracks } = await res.json();
const audio = new Audio(tracks[0].streamUrl);  // 30s preview plays immediately
audio.play();

// Full track (async):
if (tracks[0].fullRetrieveUrl) {
  const job = await fetch(tracks[0].fullRetrieveUrl, { method: "POST" }).then(r => r.json());
  // poll job.statusUrl until completed, then job.downloadUrl
}

## Notes

- Deezer full-track extraction requires private ARL + decryption and violates ToS.
  Official 30s previews are used for instant playback.
- Full files come from Rayven's Telegram bot pipeline (env sessions only, no Neon).
- Pulse and Rayven fail independently.
- All responses include full CORS headers.
`;
  return text(body, 200, { "Content-Type": "text/plain; charset=utf-8" });
}
