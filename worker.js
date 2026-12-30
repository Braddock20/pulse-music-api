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
        let rayvenReachable = false;
        let rayvenError = null;
        let rayvenHealth = null;
        if (rayvenBase) {
          try {
            const ctrl = new AbortController();
            const t = setTimeout(function () { ctrl.abort(); }, 8000);
            const rr = await fetch(rayvenBase + "/health", {
              headers: { "User-Agent": "PulseMusic/1.3.4", Accept: "application/json" },
              signal: ctrl.signal,
            });
            clearTimeout(t);
            rayvenReachable = rr.ok;
            if (rr.ok) {
              try { rayvenHealth = await rr.json(); } catch (_) {}
            } else {
              rayvenError = "HTTP " + rr.status;
            }
          } catch (e) {
            rayvenError = String(e && e.message || e);
          }
        }
        return json({
          ok: true,
          service: "pulse",
          version: "1.4.2",
          time: new Date().toISOString(),
          rayvenConfigured: !!rayvenBase,
          rayvenBase: rayvenBase ? rayvenBase.replace(/^https?:\/\//, "") : null,
          rayvenReachable: rayvenReachable,
          rayvenError: rayvenError,
          rayvenTelegram: rayvenHealth && rayvenHealth.telegram,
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
    thumbnail: t.cover || t.thumbnail || t.thumb || null,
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

/** Fill missing bot thumbnails from Deezer cover art (title+artist lookup). */
async function enrichBotThumbnails(tracks) {
  const need = tracks.filter(function (t) {
    return t && !t.thumbnail && t.title;
  }).slice(0, 8);
  await Promise.all(need.map(async function (t) {
    try {
      const q = (t.title + " " + (t.artist || "")).trim();
      const data = await fetchJson(
        "https://api.deezer.com/search?q=" + encodeURIComponent(q) + "&limit=1"
      );
      const hit = data && data.data && data.data[0];
      if (hit && hit.album) {
        t.thumbnail = hit.album.cover_medium || hit.album.cover || hit.album.cover_small || null;
      }
    } catch (_) {}
  }));
  return tracks;
}

async function fetchRayvenSmartSearch(rayvenBase, q, limit) {
  if (!rayvenBase) return null;
  const ask = Math.min(40, Math.max(limit * 2, 20));
  const u = rayvenBase + "/api/v1/search?q=" + encodeURIComponent(q)
    + "&limit=" + ask
    + "&bots=1&mode=smart&timeoutMs=9000";
  const ctrl = new AbortController();
  const timer = setTimeout(function () { ctrl.abort(); }, 20000);
  try {
    const r = await fetch(u, {
      headers: {
        "User-Agent": "PulseMusic/1.3.4 (smart-search)",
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

  // Default: bot fallback ON whenever Rayven is configured (works for any client app).
  // Opt out:  /search?bots=0
  // Typeahead must use /suggest (never hits bots).
  // Explicit on: /search?bots=1 or mode=full (same as default when Rayven is set).
  const botsParam = String(url.searchParams.get("bots") || url.searchParams.get("full") || "").toLowerCase();
  const modeParam = String(url.searchParams.get("mode") || "").toLowerCase();
  const botsOff = ["0", "false", "no", "off"].includes(botsParam);
  const botsOn = ["1", "true", "yes"].includes(botsParam) || modeParam === "full";
  const allowBots = !botsOff && (botsOn || !!rayvenBase);

  const origin = url.origin;
  const strategy = { catalog: null, botFallback: false, reason: null, allowBots: allowBots };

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
  // If weak, consult Rayven Telegram bots (same /search — no new endpoint).
  const weak = resultsAreWeak(catalog, q);
  let botTracks = [];
  let rayvenMeta = null;

  if (weak && rayvenBase && allowBots) {
    strategy.botFallback = true;
    strategy.reason = !catalog.length ? "no-catalog-hits" : "low-relevance-catalog";
    try {
      const rv = await fetchRayvenSmartSearch(rayvenBase, q, limit);
      rayvenMeta = {
        source: rv && rv.source,
        deezerCount: rv && rv.deezerCount,
        botCount: rv && rv.botCount,
        topScore: rv && rv.topScore,
        fallbackUsed: rv && rv.fallbackUsed,
      };
      const rows = (rv && (rv.results || rv.tracks)) || [];
      botTracks = rows
        .filter(function (t) {
          if (!(t.source === "telegram" || t.provider) || !(t.title || t.artist)) return false;
          const prov = String(t.provider || "").replace(/^@/, "").toLowerCase();
          if (prov === "deezermusicbot") return false;
          return true;
        })
        .map(function (t) {
          const n = normalizeBotTrack(t, origin, rayvenBase);
          n.matchScore = scoreAgainstQuery(q, n.title, n.artist);
          return n;
        });
      // Prefer higher-scoring bot rows first
      botTracks.sort(function (a, b) { return (b.matchScore || 0) - (a.matchScore || 0); });
      await enrichBotThumbnails(botTracks);
    } catch (e) {
      console.error("Rayven smart search failed", String(e && e.message || e));
      strategy.reason = strategy.reason + "+rayven-unreachable";
    }
  } else if (weak && allowBots && !rayvenBase) {
    strategy.reason = "low-relevance-no-rayven";
  } else if (weak && !allowBots) {
    strategy.reason = "catalog-only-no-bots-requested";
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
  const html = "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\"/>\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\"/>\n<meta name=\"color-scheme\" content=\"light dark\"/>\n<title>Pulse</title>\n<style>\n  :root {\n    --bg: #f5f5f7; --surface: #ffffff; --surface-2: #fafafa;\n    --text: #1d1d1f; --text-secondary: #6e6e73; --text-tertiary: #86868b;\n    --border: rgba(0,0,0,0.08); --border-strong: rgba(0,0,0,0.12);\n    --accent: #0071e3; --accent-hover: #0077ed; --accent-soft: rgba(0,113,227,0.08);\n    --green: #34c759; --orange: #ff9500; --red: #ff3b30;\n    --shadow: 0 2px 16px rgba(0,0,0,0.06), 0 0 1px rgba(0,0,0,0.08);\n    --shadow-lg: 0 12px 40px rgba(0,0,0,0.1);\n    --radius: 16px; --radius-sm: 12px;\n    --font: -apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Segoe UI\", Roboto, Helvetica, Arial, sans-serif;\n  }\n  @media (prefers-color-scheme: dark) {\n    :root {\n      --bg: #000; --surface: #1c1c1e; --surface-2: #2c2c2e;\n      --text: #f5f5f7; --text-secondary: #a1a1a6; --text-tertiary: #6e6e73;\n      --border: rgba(255,255,255,0.1); --border-strong: rgba(255,255,255,0.16);\n      --accent: #0a84ff; --accent-hover: #409cff; --accent-soft: rgba(10,132,255,0.15);\n      --shadow: 0 2px 16px rgba(0,0,0,0.4); --shadow-lg: 0 12px 40px rgba(0,0,0,0.5);\n    }\n  }\n  * { box-sizing: border-box; margin: 0; padding: 0; }\n  body { font-family: var(--font); background: var(--bg); color: var(--text); -webkit-font-smoothing: antialiased; line-height: 1.47; }\n  .wrap { max-width: 720px; margin: 0 auto; padding: 48px 20px 100px; }\n  header { text-align: center; margin-bottom: 28px; }\n  .logo { width: 56px; height: 56px; border-radius: 14px; background: linear-gradient(145deg,#0071e3,#00c7be); display: inline-flex; align-items: center; justify-content: center; margin-bottom: 14px; box-shadow: var(--shadow); }\n  .logo svg { width: 28px; height: 28px; fill: #fff; }\n  h1 { font-size: 32px; font-weight: 600; letter-spacing: -0.03em; margin-bottom: 4px; }\n  .subtitle { color: var(--text-secondary); font-size: 15px; }\n  .status { display: flex; gap: 10px; flex-wrap: wrap; justify-content: center; margin-bottom: 22px; }\n  .pill { display: inline-flex; align-items: center; gap: 8px; padding: 8px 14px; border-radius: 980px; background: var(--surface); border: 1px solid var(--border); font-size: 13px; font-weight: 500; color: var(--text-secondary); box-shadow: var(--shadow); }\n  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--text-tertiary); }\n  .dot.ok { background: var(--green); box-shadow: 0 0 0 3px rgba(52,199,89,.2); }\n  .dot.warn { background: var(--orange); }\n  .dot.err { background: var(--red); }\n  .search-wrap { position: relative; margin-bottom: 16px; }\n  .search-card { background: var(--surface); border-radius: var(--radius); box-shadow: var(--shadow); border: 1px solid var(--border); padding: 8px; display: flex; gap: 8px; align-items: center; }\n  .search-card:focus-within { box-shadow: var(--shadow-lg); border-color: var(--accent); }\n  .search-card input { flex: 1; border: none; outline: none; background: transparent; font-size: 17px; font-family: inherit; color: var(--text); padding: 12px 14px; }\n  .search-card input::placeholder { color: var(--text-tertiary); }\n  .suggest {\n    display: none; position: absolute; left: 0; right: 0; top: calc(100% + 6px);\n    background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-sm);\n    box-shadow: var(--shadow-lg); z-index: 20; overflow: hidden; max-height: 320px; overflow-y: auto;\n  }\n  .suggest.show { display: block; }\n  .suggest-item {\n    display: flex; gap: 12px; align-items: center; padding: 12px 14px; cursor: pointer;\n    border-bottom: 1px solid var(--border); font-size: 14px;\n  }\n  .suggest-item:last-child { border-bottom: none; }\n  .suggest-item:hover, .suggest-item.active { background: var(--accent-soft); }\n  .suggest-item .t { font-weight: 600; }\n  .suggest-item .a { color: var(--text-secondary); font-size: 13px; }\n  .suggest-hint { padding: 10px 14px; font-size: 12px; color: var(--text-tertiary); border-top: 1px solid var(--border); }\n  .btn { appearance: none; border: none; font-family: inherit; font-size: 15px; font-weight: 500; border-radius: 980px; padding: 10px 18px; cursor: pointer; }\n  .btn:disabled { opacity: .45; cursor: not-allowed; }\n  .btn-primary { background: var(--accent); color: #fff; }\n  .btn-secondary { background: var(--accent-soft); color: var(--accent); }\n  .btn-sm { padding: 7px 14px; font-size: 13px; }\n  .banner { display: none; margin-bottom: 14px; padding: 12px 14px; border-radius: 12px; background: var(--accent-soft); color: var(--accent); font-size: 13px; font-weight: 500; }\n  .banner.show { display: block; }\n  .section-label { font-size: 13px; font-weight: 600; color: var(--text-tertiary); text-transform: uppercase; letter-spacing: .04em; margin: 8px 4px 12px; }\n  .results { display: flex; flex-direction: column; gap: 10px; }\n  .track { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 14px; display: grid; grid-template-columns: 56px 1fr auto; gap: 14px; align-items: center; box-shadow: var(--shadow); }\n  .track.playing { border-color: var(--accent); background: var(--accent-soft); }\n  .track.bot { border-color: rgba(0,113,227,.25); }\n  .art { width: 56px; height: 56px; border-radius: 10px; object-fit: cover; background: var(--surface-2); border: 1px solid var(--border); }\n  .art-fallback { width: 56px; height: 56px; border-radius: 10px; background: linear-gradient(135deg,#5e5ce6,#bf5af2); display: flex; align-items: center; justify-content: center; color: #fff; font-size: 20px; font-weight: 600; }\n  .meta { min-width: 0; }\n  .title { font-size: 15px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }\n  .artist { font-size: 13px; color: var(--text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 2px; }\n  .badges { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px; }\n  .badge { font-size: 11px; font-weight: 500; padding: 2px 8px; border-radius: 6px; background: var(--surface-2); color: var(--text-secondary); border: 1px solid var(--border); }\n  .badge.full { background: var(--accent-soft); color: var(--accent); border-color: transparent; }\n  .badge.bot { background: rgba(191,90,242,.12); color: #bf5af2; border-color: transparent; }\n  .actions { display: flex; flex-direction: column; gap: 6px; align-items: flex-end; }\n  .empty { text-align: center; padding: 40px 20px; color: var(--text-tertiary); font-size: 15px; }\n  .error-box { display: none; background: rgba(255,59,48,.08); color: var(--red); border: 1px solid rgba(255,59,48,.2); border-radius: 12px; padding: 14px 16px; font-size: 14px; margin-bottom: 16px; }\n  .job { display: none; margin-top: 20px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 18px; box-shadow: var(--shadow); }\n  .job h3 { font-size: 15px; font-weight: 600; margin-bottom: 8px; }\n  .job .row { display: flex; justify-content: space-between; gap: 12px; font-size: 13px; color: var(--text-secondary); margin-bottom: 6px; }\n  .job .row strong { color: var(--text); font-weight: 500; }\n  .spinner { width: 16px; height: 16px; border: 2px solid var(--border-strong); border-top-color: var(--accent); border-radius: 50%; animation: spin .7s linear infinite; display: inline-block; vertical-align: middle; }\n  @keyframes spin { to { transform: rotate(360deg); } }\n  .player { position: fixed; left: 0; right: 0; bottom: 0; background: rgba(255,255,255,.85); backdrop-filter: saturate(180%) blur(20px); -webkit-backdrop-filter: saturate(180%) blur(20px); border-top: 1px solid var(--border); padding: 12px 20px calc(12px + env(safe-area-inset-bottom)); display: none; z-index: 50; }\n  @media (prefers-color-scheme: dark) { .player { background: rgba(28,28,30,.85); } }\n  .player.show { display: block; }\n  .player-inner { max-width: 720px; margin: 0 auto; display: grid; grid-template-columns: auto 1fr auto; gap: 14px; align-items: center; }\n  .player-art { width: 44px; height: 44px; border-radius: 8px; object-fit: cover; }\n  .player-title { font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }\n  .player-sub { font-size: 12px; color: var(--text-secondary); }\n  progress { width: 100%; height: 4px; margin-top: 8px; border: none; appearance: none; }\n  progress::-webkit-progress-bar { background: var(--border-strong); }\n  progress::-webkit-progress-value { background: var(--accent); }\n  .icon-btn { width: 40px; height: 40px; border-radius: 50%; border: none; background: var(--accent-soft); color: var(--accent); display: flex; align-items: center; justify-content: center; cursor: pointer; }\n  footer { margin-top: 40px; text-align: center; font-size: 12px; color: var(--text-tertiary); }\n  footer a { color: var(--accent); text-decoration: none; }\n</style>\n</head>\n<body>\n  <div class=\"wrap\">\n    <header>\n      <div class=\"logo\" aria-hidden=\"true\"><svg viewBox=\"0 0 24 24\"><path d=\"M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z\"/></svg></div>\n      <h1>Pulse</h1>\n      <p class=\"subtitle\">Type for Deezer suggestions \u00b7 Search taps bots only if needed</p>\n    </header>\n    <div class=\"status\">\n      <span class=\"pill\"><span class=\"dot\" id=\"dot-pulse\"></span> Pulse <span id=\"lbl-pulse\">\u2026</span></span>\n      <span class=\"pill\"><span class=\"dot\" id=\"dot-rayven\"></span> Rayven <span id=\"lbl-rayven\">\u2026</span></span>\n    </div>\n    <div class=\"search-wrap\">\n      <div class=\"search-card\">\n        <input id=\"q\" type=\"search\" placeholder=\"Start typing a song or artist\u2026\" autocomplete=\"off\" enterkeyhint=\"search\"/>\n        <button class=\"btn btn-primary\" id=\"btn-search\">Search</button>\n      </div>\n      <div class=\"suggest\" id=\"suggest\"></div>\n    </div>\n    <div id=\"banner\" class=\"banner\"></div>\n    <div id=\"error\" class=\"error-box\"></div>\n    <div id=\"section\" style=\"display:none\">\n      <div class=\"section-label\" id=\"section-label\">Results</div>\n      <div class=\"results\" id=\"results\"></div>\n    </div>\n    <div id=\"job\" class=\"job\"></div>\n    <div class=\"empty\" id=\"empty\">Type to see Deezer suggestions. Press Search only if the song is not in the list \u2014 that is when Telegram bots are used.</div>\n    <footer>API \u00b7 <a href=\"/docs\" target=\"_blank\">/docs</a> \u00b7 <a href=\"/health\" target=\"_blank\">/health</a></footer>\n  </div>\n  <div class=\"player\" id=\"player\">\n    <div class=\"player-inner\">\n      <img class=\"player-art\" id=\"p-art\" alt=\"\"/>\n      <div class=\"player-meta\">\n        <div class=\"player-title\" id=\"p-title\">\u2014</div>\n        <div class=\"player-sub\" id=\"p-sub\">30s preview</div>\n        <progress id=\"p-prog\" value=\"0\" max=\"100\"></progress>\n      </div>\n      <button class=\"icon-btn\" id=\"p-toggle\" aria-label=\"Play/Pause\">\n        <svg id=\"icon-play\" width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"currentColor\"><path d=\"M8 5v14l11-7z\"/></svg>\n        <svg id=\"icon-pause\" width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"currentColor\" style=\"display:none\"><path d=\"M6 5h4v14H6zm8 0h4v14h-4z\"/></svg>\n      </button>\n    </div>\n  </div>\n  <audio id=\"audio\" preload=\"none\"></audio>\n<script>\n(function () {\n  var API = location.origin;\n  function $(id) { return document.getElementById(id); }\n  var audio = $(\"audio\");\n  var pollTimer = null;\n  var suggestTimer = null;\n  var suggestSeq = 0;\n  var activeSuggest = -1;\n  var lastSuggestions = [];\n\n  function showError(msg) {\n    var el = $(\"error\");\n    if (!msg) { el.style.display = \"none\"; el.textContent = \"\"; return; }\n    el.style.display = \"block\";\n    el.textContent = msg;\n  }\n  function showBanner(msg) {\n    var el = $(\"banner\");\n    if (!msg) { el.classList.remove(\"show\"); el.textContent = \"\"; return; }\n    el.textContent = msg;\n    el.classList.add(\"show\");\n  }\n\n  async function checkHealth() {\n    try {\n      var r = await fetch(API + \"/health\");\n      var j = await r.json();\n      $(\"dot-pulse\").className = \"dot ok\";\n      $(\"lbl-pulse\").textContent = j.version || \"ok\";\n      if (j.rayvenConfigured) {\n        $(\"dot-rayven\").className = j.rayvenReachable === false ? \"dot warn\" : \"dot ok\";\n        $(\"lbl-rayven\").textContent = j.rayvenReachable === false ? \"unreachable\" : \"configured\";\n      } else {\n        $(\"dot-rayven\").className = \"dot warn\";\n        $(\"lbl-rayven\").textContent = \"not set\";\n      }\n    } catch (e) {\n      $(\"dot-pulse\").className = \"dot err\";\n      $(\"lbl-pulse\").textContent = \"down\";\n    }\n  }\n\n  function isBot(t) { return String(t.source || \"\").indexOf(\"telegram\") === 0; }\n\n  function artEl(t) {\n    var src = t.thumbnail || t.cover || t.thumb || \"\";\n    if (src) return '<img class=\"art\" src=\"' + src + '\" alt=\"\" loading=\"lazy\" onerror=\"this.style.display=\\'none\\';this.nextSibling&&(this.nextSibling.style.display=\\'flex\\')\"/>' +\n      '<div class=\"art-fallback\" style=\"display:none\">' + (t.title || \"?\").charAt(0).toUpperCase() + \"</div>\";\n    return '<div class=\"art-fallback\">' + (t.title || \"?\").charAt(0).toUpperCase() + \"</div>\";\n  }\n\n  function hideSuggest() {\n    $(\"suggest\").classList.remove(\"show\");\n    activeSuggest = -1;\n  }\n\n  function renderSuggest(items, q) {\n    var box = $(\"suggest\");\n    if (!items || !items.length) {\n      box.innerHTML = '<div class=\"suggest-hint\">No Deezer suggestions \u2014 press Search to try Telegram bots</div>';\n      box.classList.add(\"show\");\n      lastSuggestions = [];\n      return;\n    }\n    lastSuggestions = items;\n    var html = items.map(function (s, i) {\n      return '<div class=\"suggest-item\" data-i=\"' + i + '\"><div><div class=\"t\"></div><div class=\"a\"></div></div></div>';\n    }).join(\"\") + '<div class=\"suggest-hint\">Deezer only while typing \u00b7 Search uses bots if the track is missing</div>';\n    box.innerHTML = html;\n    var nodes = box.querySelectorAll(\".suggest-item\");\n    items.forEach(function (s, i) {\n      nodes[i].querySelector(\".t\").textContent = s.title || \"\";\n      nodes[i].querySelector(\".a\").textContent = s.artist || \"\";\n      nodes[i].addEventListener(\"mousedown\", function (e) {\n        e.preventDefault();\n        pickSuggest(s);\n      });\n    });\n    box.classList.add(\"show\");\n  }\n\n  function pickSuggest(s) {\n    hideSuggest();\n    $(\"q\").value = ((s.title || \"\") + (s.artist ? \" \" + s.artist : \"\")).trim();\n    // Catalog search only \u2014 no bots for a known Deezer pick\n    runSearch({ bots: false, fromSuggest: true, id: s.id });\n  }\n\n  async function loadSuggest(q) {\n    var seq = ++suggestSeq;\n    if (q.length < 2) { hideSuggest(); return; }\n    try {\n      var r = await fetch(API + \"/suggest?q=\" + encodeURIComponent(q));\n      var j = await r.json();\n      if (seq !== suggestSeq) return;\n      renderSuggest(j.suggestions || j.results || [], q);\n    } catch (e) {\n      if (seq === suggestSeq) hideSuggest();\n    }\n  }\n\n  $(\"q\").addEventListener(\"input\", function () {\n    var q = $(\"q\").value.trim();\n    clearTimeout(suggestTimer);\n    if (q.length < 2) { hideSuggest(); return; }\n    suggestTimer = setTimeout(function () { loadSuggest(q); }, 280);\n  });\n  $(\"q\").addEventListener(\"keydown\", function (e) {\n    var box = $(\"suggest\");\n    var items = box.querySelectorAll(\".suggest-item\");\n    if (e.key === \"ArrowDown\" && items.length) {\n      e.preventDefault();\n      activeSuggest = Math.min(items.length - 1, activeSuggest + 1);\n      items.forEach(function (n, i) { n.classList.toggle(\"active\", i === activeSuggest); });\n    } else if (e.key === \"ArrowUp\" && items.length) {\n      e.preventDefault();\n      activeSuggest = Math.max(0, activeSuggest - 1);\n      items.forEach(function (n, i) { n.classList.toggle(\"active\", i === activeSuggest); });\n    } else if (e.key === \"Enter\") {\n      if (activeSuggest >= 0 && lastSuggestions[activeSuggest]) {\n        e.preventDefault();\n        pickSuggest(lastSuggestions[activeSuggest]);\n      } else {\n        hideSuggest();\n        runSearch({ bots: true });\n      }\n    } else if (e.key === \"Escape\") {\n      hideSuggest();\n    }\n  });\n  document.addEventListener(\"click\", function (e) {\n    if (!$(\"suggest\").contains(e.target) && e.target !== $(\"q\")) hideSuggest();\n  });\n\n  function renderTracks(tracks, query, strategy) {\n    $(\"empty\").style.display = \"none\";\n    $(\"section\").style.display = \"block\";\n    var nBot = 0;\n    tracks.forEach(function (t) { if (isBot(t)) nBot++; });\n    var label = tracks.length + \" result\" + (tracks.length === 1 ? \"\" : \"s\");\n    if (nBot) label += \" \u00b7 \" + nBot + \" from Telegram bots\";\n    if (query) label += \" for \u201c\" + query + \"\u201d\";\n    $(\"section-label\").textContent = label;\n    if (strategy && strategy.botFallback) {\n      showBanner(\"Not found cleanly in Deezer \u2014 included Telegram bot matches. Use Get full audio on those rows.\");\n    } else if (strategy && strategy.reason === \"catalog-only-no-bots-requested\") {\n      showBanner(\"Catalog results only. Press Search again if you need Telegram bots for a missing track.\");\n      showBanner(\"\");\n    } else {\n      showBanner(\"\");\n    }\n    var root = $(\"results\");\n    root.innerHTML = \"\";\n    tracks.forEach(function (t) {\n      var card = document.createElement(\"div\");\n      card.className = \"track\" + (isBot(t) ? \" bot\" : \"\");\n      var canFull = !!t.fullRetrieveUrl;\n      var badges = \"\";\n      if (t.durationText) badges += '<span class=\"badge\">' + t.durationText + \"</span>\";\n      if (t.source) badges += '<span class=\"badge' + (isBot(t) ? \" bot\" : \"\") + '\">' + t.source + \"</span>\";\n      if (typeof t.matchScore === \"number\") badges += '<span class=\"badge\">' + Math.round(t.matchScore * 100) + \"% match</span>\";\n      if (canFull) badges += '<span class=\"badge full\">Full available</span>';\n      var actions = \"\";\n      if (t.streamUrl) actions += '<button class=\"btn btn-primary btn-sm btn-play\">Play 30s</button>';\n      if (canFull) actions += '<button class=\"btn ' + (t.streamUrl ? \"btn-secondary\" : \"btn-primary\") + ' btn-sm btn-full\">' + (isBot(t) ? \"Get full audio\" : \"Get full\") + \"</button>\";\n      card.innerHTML = artEl(t) + '<div class=\"meta\"><div class=\"title\"></div><div class=\"artist\"></div><div class=\"badges\">' + badges + '</div></div><div class=\"actions\">' + actions + '</div>';\n      card.querySelector(\".title\").textContent = t.title || \"Untitled\";\n      card.querySelector(\".artist\").textContent = t.artist || \"\";\n      var playBtn = card.querySelector(\".btn-play\");\n      if (playBtn) playBtn.addEventListener(\"click\", function () { playPreview(t, card); });\n      var fullBtn = card.querySelector(\".btn-full\");\n      if (fullBtn) fullBtn.addEventListener(\"click\", function () { startFull(t, fullBtn); });\n      root.appendChild(card);\n    });\n  }\n\n  function playPreview(track, card) {\n    document.querySelectorAll(\".track.playing\").forEach(function (el) { el.classList.remove(\"playing\"); });\n    card.classList.add(\"playing\");\n    audio.src = track.streamUrl;\n    audio.play().catch(function () {});\n    $(\"player\").classList.add(\"show\");\n    $(\"p-title\").textContent = track.title || \"\";\n    $(\"p-sub\").textContent = (track.artist || \"\") + \" \u00b7 30s preview\";\n    if (track.thumbnail) { $(\"p-art\").src = track.thumbnail; $(\"p-art\").style.display = \"block\"; }\n    else $(\"p-art\").style.display = \"none\";\n    $(\"icon-play\").style.display = \"none\";\n    $(\"icon-pause\").style.display = \"block\";\n  }\n  $(\"p-toggle\").addEventListener(\"click\", function () {\n    if (audio.paused) { audio.play(); $(\"icon-play\").style.display = \"none\"; $(\"icon-pause\").style.display = \"block\"; }\n    else { audio.pause(); $(\"icon-play\").style.display = \"block\"; $(\"icon-pause\").style.display = \"none\"; }\n  });\n  audio.addEventListener(\"timeupdate\", function () {\n    if (!audio.duration) return;\n    $(\"p-prog\").value = (audio.currentTime / audio.duration) * 100;\n  });\n  audio.addEventListener(\"ended\", function () {\n    $(\"icon-play\").style.display = \"block\";\n    $(\"icon-pause\").style.display = \"none\";\n    $(\"p-prog\").value = 0;\n  });\n\n  async function runSearch(opts) {\n    opts = opts || {};\n    var q = $(\"q\").value.trim();\n    if (!q && !opts.id) return;\n    hideSuggest();\n    showError(\"\");\n    var useBots = opts.bots !== false; // Search button defaults to bots allowed\n    showBanner(useBots ? \"Searching catalog, then bots only if needed\u2026\" : \"Loading Deezer match\u2026\");\n    $(\"btn-search\").disabled = true;\n    $(\"btn-search\").textContent = useBots ? \"Searching\u2026\" : \"Loading\u2026\";\n    try {\n      var url;\n      if (opts.id && !useBots) {\n        url = API + \"/track?id=\" + encodeURIComponent(opts.id);\n        var r = await fetch(url);\n        var j = await r.json();\n        var tracks = j.track ? [j.track] : [];\n        if (!tracks.length) throw new Error(\"Track not found\");\n        renderTracks(tracks, q, { botFallback: false, reason: \"suggest-pick\" });\n      } else {\n        url = API + \"/search?q=\" + encodeURIComponent(q) + \"&limit=20\";\n        if (useBots) url += \"&bots=1\";\n        var r2 = await fetch(url);\n        var j2 = await r2.json();\n        if (!j2.ok && !j2.tracks) throw new Error(j2.error || \"Search failed\");\n        var tracks2 = j2.tracks || [];\n        if (!tracks2.length) {\n          $(\"section\").style.display = \"none\";\n          $(\"empty\").style.display = \"block\";\n          $(\"empty\").textContent = useBots\n            ? \"No catalog or bot matches for \u201c\" + q + \"\u201d.\"\n            : \"No Deezer match. Press Search to try Telegram bots.\";\n          showBanner(\"\");\n        } else {\n          renderTracks(tracks2, q, j2.strategy);\n        }\n      }\n    } catch (e) {\n      showError(String(e.message || e));\n      showBanner(\"\");\n    } finally {\n      $(\"btn-search\").disabled = false;\n      $(\"btn-search\").textContent = \"Search\";\n    }\n  }\n\n  $(\"btn-search\").addEventListener(\"click\", function () { runSearch({ bots: true }); });\n\n  async function startFull(track, btn) {\n    showError(\"\");\n    btn.disabled = true;\n    btn.textContent = \"Starting\u2026\";\n    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }\n    try {\n      var body = isBot(track)\n        ? { track: { title: track.title, artist: track.artist } }\n        : { id: track.id, track: { id: track.id, title: track.title, artist: track.artist } };\n      var r = await fetch(API + \"/full\", {\n        method: \"POST\",\n        headers: { \"Content-Type\": \"application/json\" },\n        body: JSON.stringify(body)\n      });\n      var j = await r.json();\n      if (!j.ok) throw new Error(j.error || j.hint || \"Full retrieve failed\");\n      showJob(j, track);\n      if (j.statusUrl) pollJob(j.statusUrl, j.downloadUrl);\n    } catch (e) {\n      showError(String(e.message || e));\n      btn.disabled = false;\n      btn.textContent = isBot(track) ? \"Get full audio\" : \"Get full\";\n    }\n  }\n\n  function escapeHtml(s) {\n    return String(s || \"\").replace(/&/g,\"&amp;\").replace(/</g,\"&lt;\").replace(/>/g,\"&gt;\").replace(/\"/g,\"&quot;\");\n  }\n  function showJob(job, track) {\n    var el = $(\"job\");\n    el.style.display = \"block\";\n    el.innerHTML = \"<h3>Full track job</h3>\" +\n      '<div class=\"row\"><span>Track</span><strong>' + escapeHtml((track && track.title) || \"\") + \"</strong></div>\" +\n      '<div class=\"row\"><span>Status</span><strong id=\"job-status\">' + escapeHtml(job.status || \"queued\") + ' <span class=\"spinner\"></span></strong></div>' +\n      '<div class=\"row\"><span>Job ID</span><strong style=\"font-family:ui-monospace,monospace;font-size:12px\">' + escapeHtml(String(job.jobId || \"\u2014\")) + \"</strong></div>\" +\n      '<div id=\"job-actions\" style=\"margin-top:12px\"></div>';\n  }\n  function pollJob(statusUrl, downloadUrl) {\n    var tries = 0;\n    pollTimer = setInterval(async function () {\n      tries++;\n      if (tries > 90) { clearInterval(pollTimer); var s = $(\"job-status\"); if (s) s.textContent = \"timed out\"; return; }\n      try {\n        var r = await fetch(statusUrl);\n        var j = await r.json();\n        var status = j.status || j.state || \"unknown\";\n        var s = $(\"job-status\");\n        if (!s) return;\n        if (status === \"completed\" || status === \"done\" || j.downloadUrl || j.buffer) {\n          s.innerHTML = '<span style=\"color:var(--green)\">completed</span>';\n          clearInterval(pollTimer);\n          var actions = $(\"job-actions\");\n          var url = j.downloadUrl || downloadUrl;\n          if (actions && url) actions.innerHTML = '<a class=\"btn btn-primary btn-sm\" href=\"' + url + '\" target=\"_blank\" rel=\"noopener\">Download full audio</a>';\n        } else if (status === \"failed\" || status === \"error\") {\n          s.innerHTML = '<span style=\"color:var(--red)\">' + escapeHtml(status) + \"</span>\";\n          clearInterval(pollTimer);\n        } else {\n          s.innerHTML = escapeHtml(status) + ' <span class=\"spinner\"></span>';\n        }\n      } catch (e) {}\n    }, 2500);\n  }\n\n  checkHealth();\n  setInterval(checkHealth, 30000);\n})();\n</script>\n</body>\n</html>\n";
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
GET  /search?q=               ← catalog first; Telegram bots auto when Rayven set (bots=0 to disable)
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
