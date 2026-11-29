import http from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const env = (name, fallback = "") => process.env[name]?.trim() || fallback;
const key = env("MUZO_API_KEY");
const secret = env("ID_SECRET");
for (const [name, value] of Object.entries({ MUZO_API_KEY: key, ID_SECRET: secret })) {
  if (!value) {
    console.error("Missing config: " + name);
    process.exit(1);
  }
}

const muzo = new URL(env("MUZO_BASE_URL", "https://data.kouzu.in"));
if (muzo.origin !== "https://data.kouzu.in" || muzo.pathname !== "/" ||
    muzo.username || muzo.password || muzo.search || muzo.hash) {
  throw new Error("MUZO_BASE_URL must be https://data.kouzu.in");
}
const port = Number(env("PORT", "3000"));
const publicUrl = new URL(env("ADDON_PUBLIC_URL", env("RENDER_EXTERNAL_URL", "http://localhost:" + port)));
const videoId = /^[A-Za-z0-9_-]{11}$/;
const mediaLifetime = 30 * 60_000;
const searchCache = new Map();
const streamCache = new Map();

function sign(value) {
  return createHmac("sha256", secret).update(value).digest("base64url").slice(0, 22);
}

function validSignature(value, signature) {
  const expected = Buffer.from(sign(value));
  const provided = Buffer.from(signature ?? "");
  return provided.length === expected.length && timingSafeEqual(expected, provided);
}

function trackToken(id) {
  const payload = Buffer.from(id).toString("base64url");
  return "muzo_" + payload + "." + sign(payload);
}

function readTrackToken(token) {
  const match = /^muzo_([A-Za-z0-9_-]{15})\.([A-Za-z0-9_-]{22})$/.exec(token);
  if (!match || !validSignature(match[1], match[2])) return null;
  const id = Buffer.from(match[1], "base64url").toString();
  return videoId.test(id) ? id : null;
}

async function cached(cache, key, ttl, load) {
  const existing = cache.get(key);
  if (existing?.expires > Date.now()) return existing.result;
  const entry = { expires: Date.now() + ttl, result: load() };
  cache.set(key, entry);
  while (cache.size > 500) cache.delete(cache.keys().next().value);
  try {
    return await entry.result;
  } catch (error) {
    if (cache.get(key) === entry) cache.delete(key);
    throw error;
  }
}

async function muzoJson(path, parameters) {
  const url = new URL(path, muzo);
  url.search = new URLSearchParams(parameters);
  const response = await fetch(url, {
    headers: { "X-API-Key": key, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error("Muzo request failed"), { status: response.status });
  }
  return response.json();
}

function durationSeconds(track) {
  const milliseconds = track.durationMs ?? track.duration_ms;
  if (milliseconds != null && Number.isFinite(Number(milliseconds))) return Number(milliseconds) / 1000;
  const value = track.durationSeconds ?? track.duration_seconds ?? track.durationSec ?? track.duration;
  if (typeof value === "string" && /^\d+(?::\d{2}){1,2}$/.test(value)) {
    return value.split(":").reduce((seconds, part) => seconds * 60 + Number(part), 0);
  }
  const seconds = Number(value);
  return seconds > 0 && Number.isFinite(seconds) ? seconds : undefined;
}

function normalizeTrack(track) {
  const id = track?.videoId ?? track?.video_id ?? track?.id;
  const title = track?.title ?? track?.name;
  if (typeof id !== "string" || !videoId.test(id) || typeof title !== "string" || !title.trim()) return null;
  const artists = track.artists ?? track.artist;
  const artist = Array.isArray(artists) ? artists.map((item) => item?.name ?? item).filter((name) => typeof name === "string").join(", ") : artists?.name ?? artists;
  const thumbnail = track.thumbnails?.at?.(-1) ?? track.thumbnail;
  return {
    id: trackToken(id),
    title,
    artist,
    album: track.album?.name ?? track.album?.title ?? (typeof track.album === "string" ? track.album : undefined),
    duration: durationSeconds(track),
    artworkURL: track.thumbnailUrl ?? track.artworkURL ?? thumbnail?.url ?? (typeof thumbnail === "string" ? thumbnail : undefined),
  };
}

async function search(query) {
  const response = await muzoJson("/ytm/search", { q: query, filter: "songs" });
  const data = response?.data ?? response;
  const rows = Array.isArray(data) ? data : data?.results ?? data?.tracks ?? data?.songs ?? data?.items;
  const tracks = Array.isArray(rows) ? rows : rows?.results ?? rows?.items ?? rows?.songs;
  return Array.isArray(tracks) ? tracks.map(normalizeTrack).filter(Boolean).slice(0, 30) : [];
}

function authorizedMediaUrl(value) {
  if (typeof value !== "string") return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  const host = url.hostname;
  if (url.protocol !== "https:" || url.port || url.username || url.password ||
      (host !== "kouzu.in" && !host.endsWith(".kouzu.in"))) return null;
  return url;
}

function resolveFlac(id) {
  return cached(streamCache, id, 20 * 60_000, async () => {
    const response = await muzoJson("/api/v1/stream/lossless", { id });
    const data = response?.data ?? response;
    if (!data || data.encrypted || String(data.format).toLowerCase() !== "flac") return null;
    const urls = [data.url, ...(Array.isArray(data.urls) ? data.urls : [])];
    return urls.map(authorizedMediaUrl).find(Boolean) ?? null;
  });
}

function send(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function serveMedia(req, res, id) {
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  const url = await resolveFlac(id);
  if (!url) return send(res, 404, { error: "FLAC unavailable" });

  const headers = { Authorization: "Bearer " + key, "Accept-Encoding": "identity" };
  if (req.headers.range) headers.Range = req.headers.range;
  const timeout = setTimeout(() => controller.abort(), 15_000);
  let response;
  try {
    response = await fetch(url, { headers, method: req.method, redirect: "error", signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
  const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (response.status !== 416 && (![200, 206].includes(response.status) || !["audio/flac", "audio/x-flac"].includes(contentType))) {
    await response.body?.cancel();
    return send(res, response.status === 404 ? 404 : 502, { error: "FLAC unavailable" });
  }

  const forwarded = { "Cache-Control": "private, no-store" };
  for (const name of ["content-type", "content-length", "content-range", "accept-ranges"]) {
    const value = response.headers.get(name);
    if (value !== null) forwarded[name] = value;
  }
  res.writeHead(response.status, forwarded);
  if (!response.body) return res.end();
  await pipeline(Readable.fromWeb(response.body), res);
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const media = /^\/media\/([A-Za-z0-9_-]{11})\.flac$/.exec(url.pathname);
    if (media && ["GET", "HEAD"].includes(req.method)) {
      const id = media[1];
      const expires = Number(url.searchParams.get("expires"));
      if (!Number.isSafeInteger(expires) || expires <= Date.now() ||
          !validSignature("media:" + id + ":" + expires, url.searchParams.get("sig"))) {
        return send(res, 404, { error: "Media link unavailable" });
      }
      return await serveMedia(req, res, id);
    }
    if (req.method !== "GET") return send(res, 405, { error: "Method not allowed" });
    if (url.pathname === "/manifest.json" || url.pathname === "/") {
      return send(res, 200, {
        id: env("ADDON_ID", "com.muzo.lossless"),
        name: env("ADDON_NAME", "Muzo Lossless"),
        version: "1.1.0",
        resources: ["search", "stream"],
        allowDownloads: 0,
      });
    }
    if (url.pathname === "/health") return send(res, 200, { ok: true });
    if (url.pathname === "/search") {
      const query = (url.searchParams.get("q") ?? "").trim();
      if (!query) return send(res, 200, { tracks: [] });
      if (query.length > 300) return send(res, 400, { error: "Query too long" });
      const tracks = await cached(searchCache, query, 5 * 60_000, () => search(query));
      return send(res, 200, { tracks });
    }

    const match = /^\/stream\/([^/]+)$/.exec(url.pathname);
    if (match) {
      const id = readTrackToken(match[1]);
      if (!id || !(await resolveFlac(id))) return send(res, 404, { error: "Track unavailable" });
      const expires = Date.now() + mediaLifetime;
      const mediaUrl = new URL("/media/" + id + ".flac", publicUrl);
      mediaUrl.search = new URLSearchParams({ expires, sig: sign("media:" + id + ":" + expires) });
      return send(res, 200, {
        url: mediaUrl.href, format: "flac", codec: "flac", container: "flac",
        quality: "LOSSLESS", manifest: "none", encrypted: false, lossless: true,
      });
    }
    send(res, 404, { error: "Not found" });
  } catch (error) {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    console.error("Muzo request failed", error.status ?? error.name);
    send(res, error.status === 429 ? 429 : 502, { error: "Upstream unavailable" });
  }
}).listen(port, env("HOST", "0.0.0.0"), () => console.log("Muzo addon listening on port " + port));

