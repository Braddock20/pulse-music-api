/**
 * Pulse Music API v1.3 — Cloudflare Worker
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
      if (path === "/") return appPage();
      if (path === "/docs") return docs(url, rayvenBase);
      if (path === "/health") {
        return json({
          ok: true,
          service: "pulse",
          version: "1.3.1",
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


/* ───────── relevance scoring ───────── */
function normText(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function scoreAgainstQuery(query, title, artist) {
  const q = normText(query);
  const tokens = q.split(" ").filter(function (t) { return t.length > 1; });
  if (!tokens.length) return 0;
  const t = normText(title);
  const a = normText(artist);
  const hay = (t + " " + a).trim();
  if (!hay) return 0;

  let hit = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (hay.indexOf(tokens[i]) !== -1) hit++;
  }
  const coverage = hit / tokens.length;
  const phrase = hay.indexOf(q) !== -1 ? 0.35 : 0;
  let titleHit = 0, artistHit = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (t.indexOf(tokens[i]) !== -1) titleHit++;
    if (a.indexOf(tokens[i]) !== -1) artistHit++;
  }
  const titleRatio = titleHit / tokens.length;
  const artistRatio = artistHit / tokens.length;

  // Prefer results where both title-ish and artist-ish tokens appear
  let score = coverage * 0.5 + titleRatio * 0.25 + artistRatio * 0.2 + phrase;
  // Soft boost when query looks like "song artist" and both sides match something
  if (titleRatio > 0 && artistRatio > 0) score += 0.12;
  return Math.max(0, Math.min(1, score));
}

function resultsAreWeak(tracks, query) {
  if (!tracks || !tracks.length) return true;
  const scored = tracks.map(function (t) {
    return scoreAgainstQuery(query, t.title, t.artist);
  });
  scored.sort(function (a, b) { return b - a; });
  const top = scored[0] || 0;
  const strong = scored.filter(function (s) { return s >= 0.55; }).length;
  const tokens = normText(query).split(" ").filter(function (t) { return t.length > 1; });
  // Long multi-word local queries often get partial token hits on unrelated catalog rows
  if (tokens.length >= 4 && top < 0.7) return true;
  if (tokens.length >= 3 && strong < 2 && top < 0.85) return true;
  return top < 0.5 || strong < 1;
}

function trackKey(t) {
  return normText(t.title) + "|" + normText(t.artist);
}

function normalizeBotTrack(t, origin, rayvenBase) {
  const title = t.title || "";
  const artist = t.artist || "";
  const id = "bot:" + encodeURIComponent((title + "|" + artist).slice(0, 120));
  const fullRetrieveUrl = (rayvenBase && origin)
    ? origin + "/full?title=" + encodeURIComponent(title) + "&artist=" + encodeURIComponent(artist)
    : null;
  return {
    id: id,
    title: title,
    artist: artist,
    album: t.album || "",
    duration: t.duration || null,
    durationText: t.duration ? formatDuration(t.duration) : "",
    explicit: false,
    thumbnail: t.cover || t.thumbnail || null,
    preview: null,
    streamUrl: null,
    fullRetrieveUrl: fullRetrieveUrl,
    source: t.provider ? ("telegram:@" + String(t.provider).replace(/^@/, "")) : "telegram",
    provider: t.provider || null,
    url: null,
    streamable: false,
    fullAvailable: !!fullRetrieveUrl,
    matchScore: typeof t.matchScore === "number" ? t.matchScore : scoreAgainstQuery(title + " " + artist, title, artist),
    label: t.label || null,
  };
}

async function fetchRayvenSmartSearch(rayvenBase, q, limit) {
  if (!rayvenBase) return null;
  const ask = Math.min(40, Math.max(limit * 2, 20));
  const u = rayvenBase + "/api/v1/search?q=" + encodeURIComponent(q)
    + "&limit=" + ask
    + "&bots=1&mode=smart";
  const ctrl = new AbortController();
  const timer = setTimeout(function () { ctrl.abort(); }, 14000);
  try {
    const r = await fetch(u, {
      headers: {
        "User-Agent": "PulseMusic/1.3.1 (smart-search)",
        Accept: "application/json",
      },
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error("Rayven search HTTP " + r.status);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

async function handleSearch(url, rayvenBase) {
  const q = (url.searchParams.get("q") || "").trim();
  const limit = Math.min(parseInt(url.searchParams.get("limit") || "20", 10) || 20, 50);
  if (!q) return json({ error: "Missing q" }, 400);

  const origin = url.origin;
  const strategy = { catalog: null, botFallback: false, reason: null };

  // 1) Catalog search (Deezer) — fast path
  let catalog = [];
  try {
    const data = await fetchJson(
      "https://api.deezer.com/search?q=" + encodeURIComponent(q) + "&limit=" + limit
    );
    catalog = (data.data || []).map(function (t) {
      const n = normalizeDeezer(t, origin, rayvenBase);
      if (!n) return null;
      n.matchScore = scoreAgainstQuery(q, n.title, n.artist);
      return n;
    }).filter(Boolean);
    catalog.sort(function (a, b) { return (b.matchScore || 0) - (a.matchScore || 0); });
    strategy.catalog = "deezer";
  } catch (e) {
    console.error("Deezer search failed", String(e && e.message || e));
    strategy.catalog = "deezer-failed";
  }

  // 2) If catalog is empty, try YouTube Music (still same /search)
  if (!catalog.length) {
    try {
      const yt = await fetchJson(
        "https://music.gemi.name.ng/api/search?q=" + encodeURIComponent(q) + "&limit=" + limit
      );
      catalog = (yt.results || []).map(function (t) {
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
          fullRetrieveUrl: rayvenBase
            ? origin + "/full?title=" + encodeURIComponent(t.title || "") + "&artist=" + encodeURIComponent(t.artist || t.channel || "")
            : null,
          source: "youtube-music",
          url: t.url || ("https://music.youtube.com/watch?v=" + vid),
          streamable: true,
          matchScore: scoreAgainstQuery(q, t.title || "", t.artist || t.channel || ""),
        };
      });
      catalog.sort(function (a, b) { return (b.matchScore || 0) - (a.matchScore || 0); });
      strategy.catalog = "youtube-music";
    } catch (e) {
      console.error("YT Music search failed", String(e && e.message || e));
    }
  }

  // 3) Smart decision: are these actually about the query?
  const weak = resultsAreWeak(catalog, q);
  let botTracks = [];
  let rayvenMeta = null;

  if (weak && rayvenBase) {
    strategy.botFallback = true;
    strategy.reason = !catalog.length
      ? "no-catalog-hits"
      : "low-relevance-catalog";
    try {
      const rv = await fetchRayvenSmartSearch(rayvenBase, q, limit);
      rayvenMeta = {
        source: rv && rv.source,
        deezerCount: rv && rv.deezerCount,
        botCount: rv && rv.botCount,
        topScore: rv && rv.topScore,
      };
      const rows = (rv && (rv.results || rv.tracks)) || [];
      botTracks = rows
        .filter(function (t) {
          // Prefer true telegram rows; keep weak deezer only if score is better later
          return (t.source === "telegram" || t.provider) && (t.title || t.artist);
        })
        .map(function (t) {
          const n = normalizeBotTrack(t, origin, rayvenBase);
          n.matchScore = scoreAgainstQuery(q, n.title, n.artist);
          return n;
        });
      // Also take any high-scoring deezer rows Rayven returned that we somehow missed
      rows.filter(function (t) {
        return t.source === "deezer" || (!t.provider && t.id && /^\d+$/.test(String(t.id)));
      }).forEach(function (t) {
        const n = {
          id: String(t.id),
          title: t.title || "",
          artist: t.artist || "",
          album: t.album || "",
          duration: t.duration || null,
          durationText: formatDuration(t.duration),
          thumbnail: t.cover || t.thumbnail || null,
          preview: t.preview || null,
          streamUrl: t.preview && origin ? origin + "/stream?id=" + t.id : null,
          fullRetrieveUrl: rayvenBase && origin ? origin + "/full?id=" + encodeURIComponent(t.id) : null,
          source: "deezer",
          url: t.link || t.url || null,
          streamable: !!t.preview,
          matchScore: scoreAgainstQuery(q, t.title || "", t.artist || ""),
        };
        catalog.push(n);
      });
    } catch (e) {
      console.error("Rayven smart search failed", String(e && e.message || e));
      strategy.reason = strategy.reason + "+rayven-unreachable";
    }
  } else if (weak && !rayvenBase) {
    strategy.reason = "low-relevance-no-rayven";
  } else {
    strategy.reason = "catalog-strong";
  }

  // 4) Merge + rank by score; reserve slots so bot hits always surface
  catalog.sort(function (a, b) { return (b.matchScore || 0) - (a.matchScore || 0); });
  botTracks.sort(function (a, b) { return (b.matchScore || 0) - (a.matchScore || 0); });

  const seen = new Set();
  function takeUnique(list, max) {
    const out = [];
    for (let i = 0; i < list.length && out.length < max; i++) {
      const t = list[i];
      const k = trackKey(t);
      if (!k || k === "|" || seen.has(k)) continue;
      seen.add(k);
      out.push(t);
    }
    return out;
  }

  let tracks;
  if (botTracks.length) {
    const botSlots = Math.min(botTracks.length, Math.max(5, Math.floor(limit / 2)));
    const catalogSlots = Math.max(0, limit - botSlots);
    const fromCatalog = takeUnique(catalog, catalogSlots);
    const fromBots = takeUnique(botTracks, botSlots);
    tracks = fromCatalog.concat(fromBots);
    tracks.sort(function (a, b) { return (b.matchScore || 0) - (a.matchScore || 0); });
  } else {
    tracks = takeUnique(catalog, limit);
  }
  if (!tracks.length) {
    return json({
      ok: false,
      error: "No matching tracks",
      query: q,
      strategy: strategy,
      rayven: rayvenMeta,
    }, 404);
  }

  const sources = {};
  tracks.forEach(function (t) {
    const s = t.source || "unknown";
    sources[s] = (sources[s] || 0) + 1;
  });

  return json({
    ok: true,
    source: strategy.botFallback ? (catalog.length ? "mixed" : "telegram") : (strategy.catalog || "deezer"),
    sources: sources,
    query: q,
    count: tracks.length,
    strategy: strategy,
    tracks: tracks,
    note: strategy.botFallback
      ? "Catalog matches were weak or empty — Telegram bot candidates included. Use fullRetrieveUrl / Get full for those rows."
      : "Use track.streamUrl in <audio src>. fullRetrieveUrl starts a Rayven full-audio job when configured.",
  });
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


/* ───────── APP (Apple-style test UI) ───────── */
function appPage() {
  const html = "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\"/>\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\"/>\n<meta name=\"color-scheme\" content=\"light dark\"/>\n<title>Pulse</title>\n<style>\n  :root {\n    --bg: #f5f5f7;\n    --surface: #ffffff;\n    --surface-2: #fafafa;\n    --text: #1d1d1f;\n    --text-secondary: #6e6e73;\n    --text-tertiary: #86868b;\n    --border: rgba(0,0,0,0.08);\n    --border-strong: rgba(0,0,0,0.12);\n    --accent: #0071e3;\n    --accent-hover: #0077ed;\n    --accent-soft: rgba(0,113,227,0.08);\n    --green: #34c759;\n    --orange: #ff9500;\n    --red: #ff3b30;\n    --shadow: 0 2px 16px rgba(0,0,0,0.06), 0 0 1px rgba(0,0,0,0.08);\n    --shadow-lg: 0 12px 40px rgba(0,0,0,0.1), 0 0 1px rgba(0,0,0,0.08);\n    --radius: 16px;\n    --radius-sm: 12px;\n    --font: -apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"SF Pro Display\", \"Segoe UI\", Roboto, Helvetica, Arial, sans-serif;\n  }\n  @media (prefers-color-scheme: dark) {\n    :root {\n      --bg: #000000;\n      --surface: #1c1c1e;\n      --surface-2: #2c2c2e;\n      --text: #f5f5f7;\n      --text-secondary: #a1a1a6;\n      --text-tertiary: #6e6e73;\n      --border: rgba(255,255,255,0.1);\n      --border-strong: rgba(255,255,255,0.16);\n      --accent-soft: rgba(10,132,255,0.15);\n      --accent: #0a84ff;\n      --accent-hover: #409cff;\n      --shadow: 0 2px 16px rgba(0,0,0,0.4);\n      --shadow-lg: 0 12px 40px rgba(0,0,0,0.5);\n    }\n  }\n  * { box-sizing: border-box; margin: 0; padding: 0; }\n  html, body { height: 100%; }\n  body {\n    font-family: var(--font);\n    background: var(--bg);\n    color: var(--text);\n    -webkit-font-smoothing: antialiased;\n    line-height: 1.47059;\n    letter-spacing: -0.022em;\n  }\n  .wrap {\n    max-width: 720px;\n    margin: 0 auto;\n    padding: 48px 20px 80px;\n  }\n  header {\n    text-align: center;\n    margin-bottom: 36px;\n  }\n  .logo {\n    width: 56px; height: 56px;\n    border-radius: 14px;\n    background: linear-gradient(145deg, #0071e3, #00c7be);\n    display: inline-flex; align-items: center; justify-content: center;\n    margin-bottom: 16px;\n    box-shadow: var(--shadow);\n  }\n  .logo svg { width: 28px; height: 28px; fill: #fff; }\n  h1 {\n    font-size: 32px;\n    font-weight: 600;\n    letter-spacing: -0.03em;\n    margin-bottom: 6px;\n  }\n  .subtitle {\n    color: var(--text-secondary);\n    font-size: 17px;\n    font-weight: 400;\n  }\n\n  /* Status strip */\n  .status {\n    display: flex;\n    gap: 10px;\n    flex-wrap: wrap;\n    justify-content: center;\n    margin-bottom: 28px;\n  }\n  .pill {\n    display: inline-flex;\n    align-items: center;\n    gap: 8px;\n    padding: 8px 14px;\n    border-radius: 980px;\n    background: var(--surface);\n    border: 1px solid var(--border);\n    font-size: 13px;\n    font-weight: 500;\n    color: var(--text-secondary);\n    box-shadow: var(--shadow);\n  }\n  .dot {\n    width: 8px; height: 8px; border-radius: 50%;\n    background: var(--text-tertiary);\n  }\n  .dot.ok { background: var(--green); box-shadow: 0 0 0 3px rgba(52,199,89,0.2); }\n  .dot.warn { background: var(--orange); box-shadow: 0 0 0 3px rgba(255,149,0,0.2); }\n  .dot.err { background: var(--red); box-shadow: 0 0 0 3px rgba(255,59,48,0.2); }\n\n  /* Search */\n  .search-card {\n    background: var(--surface);\n    border-radius: var(--radius);\n    box-shadow: var(--shadow);\n    border: 1px solid var(--border);\n    padding: 8px;\n    display: flex;\n    gap: 8px;\n    align-items: center;\n    margin-bottom: 24px;\n    transition: box-shadow 0.2s ease;\n  }\n  .search-card:focus-within {\n    box-shadow: var(--shadow-lg);\n    border-color: var(--accent);\n  }\n  .search-card input {\n    flex: 1;\n    border: none;\n    outline: none;\n    background: transparent;\n    font-size: 17px;\n    font-family: inherit;\n    color: var(--text);\n    padding: 12px 14px;\n  }\n  .search-card input::placeholder { color: var(--text-tertiary); }\n  .btn {\n    appearance: none;\n    border: none;\n    font-family: inherit;\n    font-size: 15px;\n    font-weight: 500;\n    border-radius: 980px;\n    padding: 10px 18px;\n    cursor: pointer;\n    transition: background 0.15s ease, transform 0.1s ease, opacity 0.15s;\n  }\n  .btn:active { transform: scale(0.97); }\n  .btn:disabled { opacity: 0.45; cursor: not-allowed; }\n  .btn-primary {\n    background: var(--accent);\n    color: #fff;\n  }\n  .btn-primary:hover:not(:disabled) { background: var(--accent-hover); }\n  .btn-secondary {\n    background: var(--accent-soft);\n    color: var(--accent);\n  }\n  .btn-ghost {\n    background: transparent;\n    color: var(--accent);\n    padding: 8px 12px;\n  }\n  .btn-sm { padding: 7px 14px; font-size: 13px; }\n\n  /* Results */\n  .section-label {\n    font-size: 13px;\n    font-weight: 600;\n    color: var(--text-tertiary);\n    text-transform: uppercase;\n    letter-spacing: 0.04em;\n    margin: 8px 4px 12px;\n  }\n  .results {\n    display: flex;\n    flex-direction: column;\n    gap: 10px;\n  }\n  .track {\n    background: var(--surface);\n    border: 1px solid var(--border);\n    border-radius: var(--radius-sm);\n    padding: 14px;\n    display: grid;\n    grid-template-columns: 56px 1fr auto;\n    gap: 14px;\n    align-items: center;\n    box-shadow: var(--shadow);\n    transition: border-color 0.15s ease;\n  }\n  .track.playing {\n    border-color: var(--accent);\n    background: var(--accent-soft);\n  }\n  .art {\n    width: 56px; height: 56px;\n    border-radius: 10px;\n    object-fit: cover;\n    background: var(--surface-2);\n    border: 1px solid var(--border);\n  }\n  .art-fallback {\n    width: 56px; height: 56px;\n    border-radius: 10px;\n    background: linear-gradient(135deg, #5e5ce6, #bf5af2);\n    display: flex; align-items: center; justify-content: center;\n    color: #fff; font-size: 20px; font-weight: 600;\n  }\n  .meta { min-width: 0; }\n  .title {\n    font-size: 15px;\n    font-weight: 600;\n    white-space: nowrap;\n    overflow: hidden;\n    text-overflow: ellipsis;\n  }\n  .artist {\n    font-size: 13px;\n    color: var(--text-secondary);\n    white-space: nowrap;\n    overflow: hidden;\n    text-overflow: ellipsis;\n    margin-top: 2px;\n  }\n  .badges {\n    display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px;\n  }\n  .badge {\n    font-size: 11px;\n    font-weight: 500;\n    padding: 2px 8px;\n    border-radius: 6px;\n    background: var(--surface-2);\n    color: var(--text-secondary);\n    border: 1px solid var(--border);\n  }\n  .badge.full { background: var(--accent-soft); color: var(--accent); border-color: transparent; }\n  .actions {\n    display: flex;\n    flex-direction: column;\n    gap: 6px;\n    align-items: flex-end;\n  }\n  .empty {\n    text-align: center;\n    padding: 48px 20px;\n    color: var(--text-tertiary);\n    font-size: 15px;\n  }\n  .error-box {\n    background: rgba(255,59,48,0.08);\n    color: var(--red);\n    border: 1px solid rgba(255,59,48,0.2);\n    border-radius: var(--radius-sm);\n    padding: 14px 16px;\n    font-size: 14px;\n    margin-bottom: 16px;\n  }\n\n  /* Player bar */\n  .player {\n    position: fixed;\n    left: 0; right: 0; bottom: 0;\n    background: rgba(255,255,255,0.85);\n    backdrop-filter: saturate(180%) blur(20px);\n    -webkit-backdrop-filter: saturate(180%) blur(20px);\n    border-top: 1px solid var(--border);\n    padding: 12px 20px calc(12px + env(safe-area-inset-bottom));\n    display: none;\n    z-index: 50;\n  }\n  @media (prefers-color-scheme: dark) {\n    .player { background: rgba(28,28,30,0.85); }\n  }\n  .player.show { display: block; }\n  .player-inner {\n    max-width: 720px;\n    margin: 0 auto;\n    display: grid;\n    grid-template-columns: auto 1fr auto;\n    gap: 14px;\n    align-items: center;\n  }\n  .player-art {\n    width: 44px; height: 44px;\n    border-radius: 8px;\n    object-fit: cover;\n  }\n  .player-meta { min-width: 0; }\n  .player-title {\n    font-size: 14px; font-weight: 600;\n    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;\n  }\n  .player-sub {\n    font-size: 12px; color: var(--text-secondary);\n  }\n  .player-controls { display: flex; gap: 8px; align-items: center; }\n  .icon-btn {\n    width: 40px; height: 40px;\n    border-radius: 50%;\n    border: none;\n    background: var(--accent-soft);\n    color: var(--accent);\n    display: flex; align-items: center; justify-content: center;\n    cursor: pointer;\n  }\n  .icon-btn:hover { background: var(--accent); color: #fff; }\n  progress {\n    width: 100%;\n    height: 4px;\n    margin-top: 8px;\n    border: none;\n    border-radius: 2px;\n    overflow: hidden;\n    appearance: none;\n  }\n  progress::-webkit-progress-bar { background: var(--border-strong); border-radius: 2px; }\n  progress::-webkit-progress-value { background: var(--accent); border-radius: 2px; }\n\n  /* Full job panel */\n  .job {\n    margin-top: 20px;\n    background: var(--surface);\n    border: 1px solid var(--border);\n    border-radius: var(--radius);\n    padding: 18px;\n    box-shadow: var(--shadow);\n  }\n  .job h3 {\n    font-size: 15px;\n    font-weight: 600;\n    margin-bottom: 8px;\n  }\n  .job .row {\n    display: flex;\n    justify-content: space-between;\n    gap: 12px;\n    font-size: 13px;\n    color: var(--text-secondary);\n    margin-bottom: 6px;\n  }\n  .job .row strong { color: var(--text); font-weight: 500; }\n  .spinner {\n    width: 16px; height: 16px;\n    border: 2px solid var(--border-strong);\n    border-top-color: var(--accent);\n    border-radius: 50%;\n    animation: spin 0.7s linear infinite;\n    display: inline-block;\n    vertical-align: middle;\n  }\n  @keyframes spin { to { transform: rotate(360deg); } }\n\n  footer {\n    margin-top: 40px;\n    text-align: center;\n    font-size: 12px;\n    color: var(--text-tertiary);\n  }\n  footer a { color: var(--accent); text-decoration: none; }\n</style>\n</head>\n<body>\n  <div class=\"wrap\">\n    <header>\n      <div class=\"logo\" aria-hidden=\"true\">\n        <svg viewBox=\"0 0 24 24\"><path d=\"M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z\"/></svg>\n      </div>\n      <h1>Pulse</h1>\n      <p class=\"subtitle\">Search \u00b7 30s previews \u00b7 full tracks via Rayven</p>\n    </header>\n\n    <div class=\"status\" id=\"status\">\n      <span class=\"pill\"><span class=\"dot\" id=\"dot-pulse\"></span> Pulse <span id=\"lbl-pulse\">\u2026</span></span>\n      <span class=\"pill\"><span class=\"dot\" id=\"dot-rayven\"></span> Rayven <span id=\"lbl-rayven\">\u2026</span></span>\n    </div>\n\n    <div class=\"search-card\">\n      <input id=\"q\" type=\"search\" placeholder=\"Search songs, artists\u2026\" autocomplete=\"off\" enterkeyhint=\"search\"/>\n      <button class=\"btn btn-primary\" id=\"btn-search\">Search</button>\n    </div>\n\n    <div id=\"error\" class=\"error-box\" style=\"display:none\"></div>\n\n    <div id=\"section\" style=\"display:none\">\n      <div class=\"section-label\" id=\"section-label\">Results</div>\n      <div class=\"results\" id=\"results\"></div>\n    </div>\n\n    <div id=\"job\" class=\"job\" style=\"display:none\"></div>\n\n    <div class=\"empty\" id=\"empty\">\n      Search for a track to test previews and full retrieval.\n    </div>\n\n    <footer>\n      API docs \u00b7 <a href=\"/docs\" target=\"_blank\">/docs</a>\n      \u00b7 Health \u00b7 <a href=\"/health\" target=\"_blank\">/health</a>\n    </footer>\n  </div>\n\n  <div class=\"player\" id=\"player\">\n    <div class=\"player-inner\">\n      <img class=\"player-art\" id=\"p-art\" alt=\"\"/>\n      <div class=\"player-meta\">\n        <div class=\"player-title\" id=\"p-title\">\u2014</div>\n        <div class=\"player-sub\" id=\"p-sub\">30s preview</div>\n        <progress id=\"p-prog\" value=\"0\" max=\"100\"></progress>\n      </div>\n      <div class=\"player-controls\">\n        <button class=\"icon-btn\" id=\"p-toggle\" title=\"Play/Pause\" aria-label=\"Play/Pause\">\n          <svg id=\"icon-play\" width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"currentColor\"><path d=\"M8 5v14l11-7z\"/></svg>\n          <svg id=\"icon-pause\" width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"currentColor\" style=\"display:none\"><path d=\"M6 5h4v14H6zm8 0h4v14h-4z\"/></svg>\n        </button>\n      </div>\n    </div>\n  </div>\n\n  <audio id=\"audio\" preload=\"none\"></audio>\n\n<script>\n(function () {\n  const API = location.origin;\n  const $ = (id) => document.getElementById(id);\n  const audio = $(\"audio\");\n  let currentId = null;\n  let pollTimer = null;\n\n  function showError(msg) {\n    const el = $(\"error\");\n    if (!msg) { el.style.display = \"none\"; el.textContent = \"\"; return; }\n    el.style.display = \"block\";\n    el.textContent = msg;\n  }\n\n  async function checkHealth() {\n    try {\n      const r = await fetch(API + \"/health\");\n      const j = await r.json();\n      $(\"dot-pulse\").className = \"dot ok\";\n      $(\"lbl-pulse\").textContent = (j.version || \"ok\");\n      if (j.rayvenConfigured) {\n        $(\"dot-rayven\").className = \"dot ok\";\n        $(\"lbl-rayven\").textContent = \"configured\";\n      } else {\n        $(\"dot-rayven\").className = \"dot warn\";\n        $(\"lbl-rayven\").textContent = \"not set\";\n      }\n    } catch (e) {\n      $(\"dot-pulse\").className = \"dot err\";\n      $(\"lbl-pulse\").textContent = \"down\";\n      $(\"dot-rayven\").className = \"dot err\";\n      $(\"lbl-rayven\").textContent = \"\u2014\";\n    }\n  }\n\n  function artEl(track) {\n    if (track.thumbnail) {\n      return '<img class=\"art\" src=\"' + track.thumbnail + '\" alt=\"\" loading=\"lazy\"/>';\n    }\n    const letter = (track.title || \"?\").charAt(0).toUpperCase();\n    return '<div class=\"art-fallback\">' + letter + \"</div>\";\n  }\n\n  function renderTracks(tracks, query) {\n    $(\"empty\").style.display = \"none\";\n    $(\"section\").style.display = \"block\";\n    $(\"section-label\").textContent = tracks.length + \" result\" + (tracks.length === 1 ? \"\" : \"s\") + (query ? \" for \u201c\" + query + \"\u201d\" : \"\");\n    const root = $(\"results\");\n    root.innerHTML = \"\";\n    tracks.forEach(function (t) {\n      const card = document.createElement(\"div\");\n      card.className = \"track\";\n      card.dataset.id = t.id;\n      const canFull = !!t.fullRetrieveUrl;\n      card.innerHTML =\n        artEl(t) +\n        '<div class=\"meta\">' +\n          '<div class=\"title\"></div>' +\n          '<div class=\"artist\"></div>' +\n          '<div class=\"badges\">' +\n            (t.durationText ? '<span class=\"badge\">' + t.durationText + \"</span>\" : \"\") +\n            (t.source ? '<span class=\"badge\">' + t.source + \"</span>\" : \"\") +\n            (typeof t.matchScore === \"number\" ? '<span class=\"badge\">' + Math.round(t.matchScore * 100) + \"% match</span>\" : \"\") +\n            (canFull ? '<span class=\"badge full\">Full available</span>' : \"\") +\n          \"</div>\" +\n        \"</div>\" +\n        '<div class=\"actions\">' +\n          (t.streamUrl\n            ? '<button class=\"btn btn-primary btn-sm btn-play\">Play 30s</button>'\n            : \"\") +\n          (canFull\n            ? '<button class=\"btn ' + (t.streamUrl ? 'btn-secondary' : 'btn-primary') + ' btn-sm btn-full\">' + (String(t.source||'').indexOf('telegram')===0 ? 'Get full audio' : 'Get full') + '</button>'\n            : (!t.streamUrl ? '<span class=\"badge\">No preview</span>' : '')) +\n        \"</div>\";\n      card.querySelector(\".title\").textContent = t.title || \"Untitled\";\n      card.querySelector(\".artist\").textContent = t.artist || \"\";\n      const playBtn = card.querySelector(\".btn-play\");\n      if (playBtn) {\n        playBtn.addEventListener(\"click\", function () { playPreview(t, card); });\n      }\n      const fullBtn = card.querySelector(\".btn-full\");\n      if (fullBtn) {\n        fullBtn.addEventListener(\"click\", function () { startFull(t, fullBtn); });\n      }\n      root.appendChild(card);\n    });\n  }\n\n  function playPreview(track, card) {\n    document.querySelectorAll(\".track.playing\").forEach(function (el) {\n      el.classList.remove(\"playing\");\n    });\n    card.classList.add(\"playing\");\n    currentId = track.id;\n    audio.src = track.streamUrl;\n    audio.play().catch(function () {});\n    $(\"player\").classList.add(\"show\");\n    $(\"p-title\").textContent = track.title || \"\";\n    $(\"p-sub\").textContent = (track.artist || \"\") + \" \u00b7 30s preview\";\n    if (track.thumbnail) {\n      $(\"p-art\").src = track.thumbnail;\n      $(\"p-art\").style.display = \"block\";\n    } else {\n      $(\"p-art\").style.display = \"none\";\n    }\n    $(\"icon-play\").style.display = \"none\";\n    $(\"icon-pause\").style.display = \"block\";\n  }\n\n  $(\"p-toggle\").addEventListener(\"click\", function () {\n    if (audio.paused) {\n      audio.play();\n      $(\"icon-play\").style.display = \"none\";\n      $(\"icon-pause\").style.display = \"block\";\n    } else {\n      audio.pause();\n      $(\"icon-play\").style.display = \"block\";\n      $(\"icon-pause\").style.display = \"none\";\n    }\n  });\n\n  audio.addEventListener(\"timeupdate\", function () {\n    if (!audio.duration) return;\n    $(\"p-prog\").value = (audio.currentTime / audio.duration) * 100;\n  });\n  audio.addEventListener(\"ended\", function () {\n    $(\"icon-play\").style.display = \"block\";\n    $(\"icon-pause\").style.display = \"none\";\n    $(\"p-prog\").value = 0;\n  });\n\n  async function search() {\n    const q = $(\"q\").value.trim();\n    if (!q) return;\n    showError(\"\");\n    $(\"btn-search\").disabled = true;\n    $(\"btn-search\").textContent = \"Searching\u2026\";\n    try {\n      const r = await fetch(API + \"/search?q=\" + encodeURIComponent(q) + \"&limit=12\");\n      const j = await r.json();\n      if (!j.ok && !j.tracks) throw new Error(j.error || \"Search failed\");\n      const tracks = j.tracks || [];\n      if (!tracks.length) {\n        $(\"section\").style.display = \"none\";\n        $(\"empty\").style.display = \"block\";\n        $(\"empty\").textContent = \"No results for \u201c\" + q + \"\u201d.\";\n      } else {\n        renderTracks(tracks, q);\n        if (j.strategy && j.strategy.botFallback) {\n          var nBot = 0;\n          tracks.forEach(function (t) { if (String(t.source || \\"\\").indexOf(\\"telegram\\") === 0) nBot++; });\n          $(\\"section-label\\").textContent = tracks.length + \\" results (\\" + nBot + \\" from Telegram bots)\\" + (q ? \\" for \\u201c\\" + q + \\"\\u201d\\" : \\"\\");\n        }\n      }\n    } catch (e) {\n      showError(String(e.message || e));\n    } finally {\n      $(\"btn-search\").disabled = false;\n      $(\"btn-search\").textContent = \"Search\";\n    }\n  }\n\n  $(\"btn-search\").addEventListener(\"click\", search);\n  $(\"q\").addEventListener(\"keydown\", function (e) {\n    if (e.key === \"Enter\") search();\n  });\n\n  async function startFull(track, btn) {\n    showError(\"\");\n    btn.disabled = true;\n    btn.textContent = \"Starting\u2026\";\n    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }\n    try {\n      const body = {\n        id: track.id,\n        track: { id: track.id, title: track.title, artist: track.artist }\n      };\n      const r = await fetch(API + \"/full\", {\n        method: \"POST\",\n        headers: { \"Content-Type\": \"application/json\" },\n        body: JSON.stringify(body)\n      });\n      const j = await r.json();\n      if (!j.ok) {\n        throw new Error(j.error || j.hint || \"Full retrieve failed\");\n      }\n      showJob(j, track);\n      if (j.statusUrl) pollJob(j.statusUrl, j.downloadUrl);\n    } catch (e) {\n      showError(String(e.message || e));\n      btn.disabled = false;\n      btn.textContent = \"Get full\";\n    }\n  }\n\n  function showJob(job, track) {\n    const el = $(\"job\");\n    el.style.display = \"block\";\n    el.innerHTML =\n      \"<h3>Full track job</h3>\" +\n      '<div class=\"row\"><span>Track</span><strong>' + escapeHtml((track && track.title) || job.track && job.track.title || \"\u2014\") + \"</strong></div>\" +\n      '<div class=\"row\"><span>Status</span><strong id=\"job-status\">' + escapeHtml(job.status || \"queued\") + ' <span class=\"spinner\"></span></strong></div>' +\n      '<div class=\"row\"><span>Job ID</span><strong style=\"font-family:ui-monospace,monospace;font-size:12px\">' + escapeHtml(String(job.jobId || \"\u2014\")) + \"</strong></div>\" +\n      (job.statusUrl ? '<div class=\"row\"><span>Status URL</span><a href=\"' + job.statusUrl + '\" target=\"_blank\" style=\"color:var(--accent);font-size:12px\">open</a></div>' : \"\") +\n      '<div id=\"job-actions\" style=\"margin-top:12px\"></div>';\n  }\n\n  function pollJob(statusUrl, downloadUrl) {\n    let tries = 0;\n    pollTimer = setInterval(async function () {\n      tries++;\n      if (tries > 90) {\n        clearInterval(pollTimer);\n        const s = $(\"job-status\");\n        if (s) s.innerHTML = \"timed out\";\n        return;\n      }\n      try {\n        const r = await fetch(statusUrl);\n        const j = await r.json();\n        const status = j.status || j.state || \"unknown\";\n        const s = $(\"job-status\");\n        if (s) {\n          if (status === \"completed\" || status === \"done\" || j.downloadUrl || j.buffer) {\n            s.innerHTML = '<span style=\"color:var(--green)\">completed</span>';\n            clearInterval(pollTimer);\n            const actions = $(\"job-actions\");\n            const url = j.downloadUrl || downloadUrl;\n            if (actions && url) {\n              actions.innerHTML =\n                '<a class=\"btn btn-primary btn-sm\" href=\"' + url + '\" target=\"_blank\" rel=\"noopener\">Download full audio</a>';\n            }\n          } else if (status === \"failed\" || status === \"error\") {\n            s.innerHTML = '<span style=\"color:var(--red)\">' + escapeHtml(status) + \"</span>\";\n            clearInterval(pollTimer);\n          } else {\n            s.innerHTML = escapeHtml(status) + ' <span class=\"spinner\"></span>';\n          }\n        }\n      } catch (_) { /* keep polling */ }\n    }, 2500);\n  }\n\n  function escapeHtml(s) {\n    return String(s || \"\")\n      .replace(/&/g, \"&amp;\")\n      .replace(/</g, \"&lt;\")\n      .replace(/>/g, \"&gt;\")\n      .replace(/\"/g, \"&quot;\");\n  }\n\n  checkHealth();\n  setInterval(checkHealth, 30000);\n})();\n</script>\n</body>\n</html>\n";
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS,
    },
  });
}

/* ───────── DOCS ───────── */

function docs(url, rayvenBase) {
  const base = url.origin;
  const body = `# Pulse Music API v1.3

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
