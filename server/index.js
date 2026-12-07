import "dotenv/config";
import express from "express";
import swaggerUi from "swagger-ui-express";
import openapiSpec from "./openapi.js";
import multer from "multer";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import acoustid from "acoustid";
import { spawn } from "node:child_process";
import { analyzeTrack } from "./gemini.js";
import { findSimilarTracksFromAgent, generativeSearch, identifyTrackFromLyrics, recommendTracksByGenre, recognizeAudioFromAgent } from "./yandex.js";

const app = express();
const upload = multer({
  dest: "/tmp/krolikov-audio",
  limits: { fileSize: 20 * 1024 * 1024 },
});
const memoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
});

const port = Number(process.env.PORT || 3001);
const acoustIdKey = (process.env.ACOUSTID_CLIENT_KEY || "").trim();
app.use(express.json({ limit: "1mb" }));

// Interactive API documentation and the raw OpenAPI 3 specification.
app.get("/api/openapi.json", (_req, res) => res.json(openapiSpec));
app.use("/api/docs", swaggerUi.serve, swaggerUi.setup(openapiSpec, {
  explorer: true,
  customSiteTitle: "Krolikov.net API — Swagger",
}));

function normalizeArtworkText(value) {
  return String(value || "")
    .normalize("NFKD")
    .toLocaleLowerCase()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function artworkArtistCredit(item) {
  const credit = item?.["artist-credit"];
  if (!Array.isArray(credit)) return "";
  return credit.map((part) => part?.name || part?.artist?.name || "").filter(Boolean).join(" ");
}

function scoreArtworkMatch({ artist, title, album }, candidate) {
  const wantedArtist = normalizeArtworkText(artist);
  const wantedTitle = normalizeArtworkText(title);
  const wantedAlbum = normalizeArtworkText(album);
  const candidateArtist = normalizeArtworkText(candidate.artist);
  const candidateTitle = normalizeArtworkText(candidate.title);
  const candidateAlbum = normalizeArtworkText(candidate.album);

  const artistExact = candidateArtist === wantedArtist;
  const artistRelated = candidateArtist.includes(wantedArtist) || wantedArtist.includes(candidateArtist);
  const titleExact = candidateTitle === wantedTitle;
  const titleRelated = candidateTitle.includes(wantedTitle) || wantedTitle.includes(candidateTitle);
  const albumExact = wantedAlbum && candidateAlbum === wantedAlbum;
  const albumRelated = wantedAlbum && (candidateAlbum.includes(wantedAlbum) || wantedAlbum.includes(candidateAlbum));

  if ((!artistExact && !artistRelated) || (!titleExact && !titleRelated)) return 0;
  return (titleExact ? 12 : 6) + (artistExact ? 10 : 5) +
    (albumExact ? 5 : albumRelated ? 2 : 0);
}

let musicBrainzQueue = Promise.resolve();
let lastMusicBrainzRequestAt = 0;

function fetchMusicBrainz(url, options) {
  const request = musicBrainzQueue.then(async () => {
    const waitMs = Math.max(0, lastMusicBrainzRequestAt + 1000 - Date.now());
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    lastMusicBrainzRequestAt = Date.now();
    return fetch(url, options);
  });
  musicBrainzQueue = request.then(() => undefined, () => undefined);
  return request;
}

async function findArtwork(artist, title, album = null) {
  if (!artist || !title) return null;

  // iTunes remains the fastest source. Keep its exact artist/title matching first.
  try {
    const wantedArtist = normalizeArtworkText(artist);
    const wantedTitle = normalizeArtworkText(title);
    const url = new URL("https://itunes.apple.com/search");
    url.searchParams.set("term", [artist, title, album].filter(Boolean).join(" "));
    url.searchParams.set("media", "music");
    url.searchParams.set("entity", "song");
    url.searchParams.set("limit", "25");
    url.searchParams.set("country", "us");

    const response = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "Krolikov/0.3.0 (artwork lookup)" },
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) {
      const data = await response.json();
      const candidates = (Array.isArray(data.results) ? data.results : [])
        .filter((item) => item?.artworkUrl100 || item?.artworkUrl60)
        .map((item) => {
          const candidateArtist = normalizeArtworkText(item.artistName);
          const candidateTitle = normalizeArtworkText(item.trackName);
          const titleExact = candidateTitle === wantedTitle;
          const artistExact = candidateArtist === wantedArtist;
          const titleMatch = titleExact || (wantedTitle.length > 3 && candidateTitle.includes(wantedTitle));
          const artistMatch = artistExact || candidateArtist.includes(wantedArtist) || wantedArtist.includes(candidateArtist);
          return {
            item,
            score: (titleExact ? 10 : titleMatch ? 4 : 0) + (artistExact ? 8 : artistMatch ? 3 : 0),
            matched: titleMatch && artistMatch,
          };
        })
        .filter((candidate) => candidate.matched)
        .sort((a, b) => b.score - a.score);
      const artwork = candidates[0]?.item?.artworkUrl100 || candidates[0]?.item?.artworkUrl60;
      if (artwork) return String(artwork)
        .replace(/^http:/i, "https:")
        .replace(/\d+x\d+bb\./i, "600x600bb.");
    }
  } catch (error) {
    console.warn("Не удалось получить обложку из iTunes:", error.message);
  }

  // MusicBrainz can return several releases for one recording. Collect and rank
  // all candidates instead of trusting the first search result.
  const candidates = new Map();
  const searches = [];

  if (album) {
    searches.push({
      type: "release",
      query: 'release:"' + String(album).replace(/"/g, '\\"') + '" AND artist:"' + String(artist).replace(/"/g, '\\"') + '"',
    });
  }

  searches.push({
    type: "recording",
    query: 'recording:"' + String(title).replace(/"/g, '\\"') + '" AND artist:"' + String(artist).replace(/"/g, '\\"') + '"',
  });
  searches.push({
    type: "recording",
    query: String(title) + " " + String(artist),
  });

  for (const search of searches) {
    try {
      const params = new URLSearchParams({
        query: search.query,
        fmt: "json",
        limit: search.type === "release" ? "15" : "10",
      });
      if (search.type === "recording") params.set("inc", "releases");

      const response = await fetchMusicBrainz("https://musicbrainz.org/ws/2/" + search.type + "/?" + params, {
        headers: {
          "User-Agent": "Krolikov/0.3.0 (https://github.com/DocesForg/krolikov-net)",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) continue;

      const data = await response.json();
      if (search.type === "release") {
        for (const release of data?.releases || []) {
          if (!release?.id) continue;
          const candidate = {
            id: release.id,
            artist: artworkArtistCredit(release),
            title,
            album: release.title || "",
          };
          const score = scoreArtworkMatch({ artist, title, album }, candidate);
          if (score) candidates.set(release.id, { ...candidate, score });
        }
      } else {
        for (const recording of data?.recordings || []) {
          const recordingCandidate = {
            artist: artworkArtistCredit(recording),
            title: recording.title || "",
            album: "",
          };
          const recordingScore = scoreArtworkMatch({ artist, title, album }, recordingCandidate);
          if (!recordingScore) continue;

          for (const release of recording.releases || []) {
            if (!release?.id) continue;
            const candidate = {
              id: release.id,
              artist: artworkArtistCredit(release) || recordingCandidate.artist,
              title: recordingCandidate.title,
              album: release.title || "",
            };
            const score = recordingScore + scoreArtworkMatch({ artist, title, album }, candidate);
            const previous = candidates.get(release.id);
            if (!previous || score > previous.score) candidates.set(release.id, { ...candidate, score });
          }
        }
      }
    } catch (error) {
      console.warn("MusicBrainz artwork search failed (" + search.type + "):", error.message);
    }
  }

  const rankedReleases = [...candidates.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 8);

  for (const release of rankedReleases) {
    try {
      const cover = await fetch("https://coverartarchive.org/release/" + release.id + "/front-500", {
        headers: { Accept: "image/avif,image/webp,image/*" },
        redirect: "follow",
        signal: AbortSignal.timeout(8000),
      });
      if (cover.ok && cover.headers.get("content-type")?.startsWith("image/")) {
        return cover.url.replace(/^http:/i, "https:");
      }
    } catch {
      // У релиза может не быть обложки — проверяем следующий подходящий релиз.
    }
  }

  return null;
}

const artworkHostAllowed = (hostname) =>
  hostname === "coverartarchive.org" ||
  hostname.endsWith(".coverartarchive.org") ||
  hostname === "mzstatic.com" ||
  hostname.endsWith(".mzstatic.com") ||
  hostname === "archive.org" ||
  hostname.endsWith(".archive.org");

app.get("/api/artwork/image", async (req, res) => {
  const rawUrl = String(req.query.url || "");
  if (!rawUrl || rawUrl.length > 2048) {
    return res.status(400).json({ error: "Некорректный адрес обложки" });
  }

  let imageUrl;
  try {
    imageUrl = new URL(rawUrl);
  } catch {
    return res.status(400).json({ error: "Некорректный адрес обложки" });
  }

  if (imageUrl.protocol !== "https:" || imageUrl.username || imageUrl.password ||
      imageUrl.port || !artworkHostAllowed(imageUrl.hostname.toLowerCase())) {
    return res.status(403).json({ error: "Источник изображения не разрешён" });
  }

  try {
    let upstream;
    for (let redirectCount = 0; redirectCount <= 4; redirectCount += 1) {
      if (!artworkHostAllowed(imageUrl.hostname.toLowerCase()) || imageUrl.protocol !== "https:") {
        return res.status(403).json({ error: "Недопустимый адрес перенаправления" });
      }

      upstream = await fetch(imageUrl, {
        headers: { Accept: "image/avif,image/webp,image/*" },
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
      });

      if (![301, 302, 303, 307, 308].includes(upstream.status)) break;
      const location = upstream.headers.get("location");
      if (!location || redirectCount === 4) {
        return res.status(502).json({ error: "Слишком много перенаправлений изображения" });
      }
      imageUrl = new URL(location, imageUrl);
    }

    if (!upstream?.ok) return res.status(upstream?.status || 502).end();
    const contentType = upstream.headers.get("content-type") || "";
    if (!contentType.startsWith("image/")) {
      return res.status(415).json({ error: "Источник вернул не изображение" });
    }

    const declaredLength = Number(upstream.headers.get("content-length") || 0);
    if (declaredLength > 8 * 1024 * 1024) {
      return res.status(413).json({ error: "Изображение слишком большое" });
    }
    const imageBuffer = Buffer.from(await upstream.arrayBuffer());
    if (!imageBuffer.length || imageBuffer.length > 8 * 1024 * 1024) {
      return res.status(413).json({ error: "Изображение слишком большое или пустое" });
    }

    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=86400, stale-while-revalidate=604800");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.send(imageBuffer);
  } catch (error) {
    console.warn("Не удалось проксировать обложку:", error.message);
    return res.status(502).json({ error: "Не удалось загрузить изображение обложки" });
  }
});

function mapRecording(recording) {
  const artist = recording?.artists?.[0]?.name || "";
  const title = recording?.title || "";
  const album = recording?.releasegroups?.[0]?.title || null;
  if (!artist || !title) return null;
  return {
    artist,
    title,
    album,
    releaseDate: null,
    artworkUrl: null,
    songUrl: null,
    source: "AcoustID / MusicBrainz",
  };
}

app.use("/api/lyrics/search", (req, _res, next) => {
  const query = String(req.query?.q || "").trim();
  if (query) {
    analyticsRequest("/events", {
      method: "POST",
      body: JSON.stringify({ query, event_type: "lyrics_search" }),
    }).catch((error) => console.warn("Не удалось сохранить историю поиска:", error.message));
  }
  next();
});

async function convertAudioToMp3(inputBuffer) {
  return await new Promise((resolve, reject) => {
    const ffmpeg = spawn("ffmpeg", [
      "-hide_banner", "-loglevel", "error",
      "-i", "pipe:0",
      "-vn", "-codec:a", "libmp3lame", "-b:a", "128k",
      "-f", "mp3", "pipe:1",
    ]);
    const output = [];
    let errorOutput = "";
    ffmpeg.stdout.on("data", (chunk) => output.push(chunk));
    ffmpeg.stderr.on("data", (chunk) => { errorOutput += chunk.toString(); });
    ffmpeg.on("error", (error) => reject(new Error(`Не удалось запустить конвертацию MP3: ${error.message}`)));
    ffmpeg.on("close", (code) => {
      if (code === 0 && output.length) resolve(Buffer.concat(output));
      else reject(new Error(errorOutput.trim() || "Не удалось преобразовать запись в MP3"));
    });
    ffmpeg.stdin.on("error", () => {});
    ffmpeg.stdin.end(inputBuffer);
  });
}

app.post("/api/yandex/recognize", memoryUpload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Аудиофайл не передан" });

  try {
    // MediaRecorder обычно создаёт WebM/Opus. Конвертируем запись в настоящий MP3
    // на сервере и передаём агенту именно MP3, а не исходный поток микрофона.
    const mp3Buffer = await convertAudioToMp3(req.file.buffer);
    const mp3File = {
      buffer: mp3Buffer,
      originalname: "microphone-recording.mp3",
      mimetype: "audio/mpeg",
    };
    const result = await recognizeAudioFromAgent(mp3File);
    const track = result?.found && result?.artist && result?.title
      ? {
          artist: String(result.artist),
          title: String(result.title),
          album: null,
          artworkUrl: await findArtwork(String(result.artist), String(result.title)),
          source: "Yandex AI Studio Agent",
        }
      : null;
    res.json({ track, confidence: result?.confidence ?? null });
  } catch (error) {
    console.error("Ошибка распознавания аудио через Yandex Agent:", error);
    res.status(502).json({
      error: error instanceof Error ? error.message : "Яндекс Агент не смог распознать аудио",
    });
  }
});

async function enrichLyricsResults(items) {
  const results = (Array.isArray(items) ? items : []).slice(0, 20);
  const basicResults = results.map((item) => ({
    ...item,
    album: item?.albumName || null,
    artworkUrl: item?.artworkUrl || null,
  }));

  // Обложки — дополнительная информация: они не должны задерживать показ текста.
  // Ограничиваем ожидание всей операции, а при медленном MusicBrainz сразу
  // возвращаем результаты LRCLIB без обложек.
  const enrichment = (async () => {
    const enriched = [];
    const artworkCandidates = results.slice(0, 4);

    for (let start = 0; start < artworkCandidates.length; start += 2) {
      const batch = artworkCandidates.slice(start, start + 2);
      const batchResults = await Promise.all(batch.map(async (item) => {
        const artist = String(item?.artistName || "").trim();
        const title = String(item?.trackName || "").trim();
        const album = String(item?.albumName || "").trim() || null;
        const artworkUrl = artist && title
          ? await findArtwork(artist, title, album).catch(() => null)
          : null;

        return {
          ...item,
          album: item?.albumName || null,
          artworkUrl,
        };
      }));
      enriched.push(...batchResults);
    }

    return [
      ...enriched,
      ...basicResults.slice(enriched.length),
    ];
  })();

  let timeoutId;
  const timeout = new Promise((resolve) => {
    timeoutId = setTimeout(() => resolve(basicResults), 2500);
  });

  try {
    return await Promise.race([enrichment, timeout]);
  } finally {
    clearTimeout(timeoutId);
  }
}

// LRCLIB может ограничивать частые запросы. Делаем небольшой интервал между
// всеми запросами, включая повторные попытки.
let lastLrcLibRequestAt = 0;
async function waitForLrcLibSlot() {
  const waitMs = Math.max(0, lastLrcLibRequestAt + 850 - Date.now());
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  lastLrcLibRequestAt = Date.now();
}

async function searchLrcLib(query) {
  const url = new URL("https://lrclib.net/api/search");
  url.searchParams.set("q", query);

  let lastStatus = 503;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await waitForLrcLibSlot();
      const response = await fetch(url, {
        headers: {
          "User-Agent": "Krolikov/0.2.0 (https://github.com/DocesForg/krolikov-net)",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(9000),
      });

      lastStatus = response.status;
      if (response.ok) {
        const data = await response.json();
        return Array.isArray(data) ? data : [];
      }

      if (![429, 500, 502, 503, 504].includes(response.status)) break;

      const retryAfter = Number(response.headers.get("retry-after") || "0");
      const waitMs = Math.min(Math.max(retryAfter * 1000, 1200 * (attempt + 1)), 6000);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    } catch {
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 1200 * (attempt + 1)));
    }
  }

  const error = new Error(`LRCLIB временно недоступен (HTTP ${lastStatus})`);
  error.code = lastStatus;
  throw error;
}

async function getLrcLibTrack(artist, title) {
  const url = new URL("https://lrclib.net/api/get");
  url.searchParams.set("artist_name", artist);
  url.searchParams.set("track_name", title);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await waitForLrcLibSlot();
      const response = await fetch(url, {
        headers: {
          "User-Agent": "Krolikov/0.2.0 (https://github.com/DocesForg/krolikov-net)",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(9000),
      });

      if (response.ok) {
        const item = await response.json();
        return item && typeof item === "object" ? item : null;
      }

      if (response.status === 404) return null;
      if (![429, 500, 502, 503, 504].includes(response.status)) return null;

      const retryAfter = Number(response.headers.get("retry-after") || "0");
      const waitMs = Math.min(Math.max(retryAfter * 1000, 1200 * (attempt + 1)), 6000);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    } catch {
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 1200 * (attempt + 1)));
    }
  }

  return null;
}


const LYRICS_STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from",
  "in", "is", "it", "of", "on", "or", "that", "the", "to", "was", "we",
  "with", "you", "your", "i", "im", "ive", "ill", "id"
]);

function normalizeLyricsText(value) {
  return String(value || "")
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/&/g, " and ")
    .replace(/@/g, " at ")
    .replace(/\b(can['’]?t)\b/g, "cannot")
    .replace(/\b(won['’]?t)\b/g, "will not")
    .replace(/\b(don['’]?t)\b/g, "do not")
    .replace(/\b(doesn['’]?t)\b/g, "does not")
    .replace(/\b(didn['’]?t)\b/g, "did not")
    .replace(/\b(isn['’]?t)\b/g, "is not")
    .replace(/\b(aren['’]?t)\b/g, "are not")
    .replace(/\b(wasn['’]?t)\b/g, "was not")
    .replace(/\b(weren['’]?t)\b/g, "were not")
    .replace(/\b(i['’]?m)\b/g, "i am")
    .replace(/\b(i['’]?ve)\b/g, "i have")
    .replace(/\b(i['’]?ll)\b/g, "i will")
    .replace(/\b(i['’]?d)\b/g, "i would")
    .replace(/\b(you['’]?re)\b/g, "you are")
    .replace(/\b(you['’]?ve)\b/g, "you have")
    .replace(/\b(you['’]?ll)\b/g, "you will")
    .replace(/\b(we['’]?re)\b/g, "we are")
    .replace(/\b(we['’]?ve)\b/g, "we have")
    .replace(/\b(they['’]?re)\b/g, "they are")
    .replace(/\b(they['’]?ve)\b/g, "they have")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function lyricsTokens(value, { meaningfulOnly = false } = {}) {
  const tokens = normalizeLyricsText(value).split(" ").filter(Boolean);
  return meaningfulOnly
    ? tokens.filter((token) => token.length > 1 && !LYRICS_STOP_WORDS.has(token))
    : tokens;
}

function damerauLevenshtein(a, b, maxDistance = Infinity) {
  if (a === b) return 0;
  if (!a || !b) return Math.max(a.length, b.length);
  if (Math.abs(a.length - b.length) > maxDistance) return maxDistance + 1;

  let previousPrevious = new Array(b.length + 1).fill(0);
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);

  for (let i = 1; i <= a.length; i += 1) {
    const current = new Array(b.length + 1);
    current[0] = i;
    let rowMin = current[0];

    for (let j = 1; j <= b.length; j += 1) {
      const substitution = previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      const insertion = current[j - 1] + 1;
      const deletion = previous[j] + 1;

      let value = Math.min(substitution, insertion, deletion);

      if (
        i > 1 &&
        j > 1 &&
        a[i - 1] === b[j - 2] &&
        a[i - 2] === b[j - 1]
      ) {
        value = Math.min(value, previousPrevious[j - 2] + 1);
      }

      current[j] = value;
      rowMin = Math.min(rowMin, value);
    }

    if (rowMin > maxDistance) return maxDistance + 1;
    previousPrevious = previous;
    previous = current;
  }

  return previous[b.length];
}

function tokenSimilarity(a, b) {
  if (a === b) return 1;
  const maxLength = Math.max(a.length, b.length);
  if (maxLength <= 2) return 0;

  const maxDistance = maxLength <= 5 ? 1 : maxLength <= 8 ? 2 : 3;
  const distance = damerauLevenshtein(a, b, maxDistance);
  if (distance > maxDistance) return 0;

  return 1 - distance / maxLength;
}

function fuzzyTokenMatch(queryToken, candidateToken) {
  if (queryToken === candidateToken) return 1;
  if (queryToken.length < 3 || candidateToken.length < 3) return 0;

  const similarity = tokenSimilarity(queryToken, candidateToken);
  if (similarity < 0.72) return 0;

  return similarity;
}

function fuzzySequenceScore(queryTokens, candidateTokens) {
  if (!queryTokens.length || !candidateTokens.length) return 0;

  let best = 0;

  // Сравниваем последовательность целиком. Пропущенные слова допускаются,
  // но каждое пропускание заметно снижает итоговый результат.
  for (let start = 0; start < candidateTokens.length; start += 1) {
    let queryIndex = 0;
    let candidateIndex = start;
    let matched = 0;
    let skips = 0;
    let gaps = 0;

    while (queryIndex < queryTokens.length && candidateIndex < candidateTokens.length) {
      const similarity = fuzzyTokenMatch(queryTokens[queryIndex], candidateTokens[candidateIndex]);

      if (similarity >= 0.78) {
        matched += similarity;
        queryIndex += 1;
        candidateIndex += 1;
        continue;
      }

      let foundAhead = false;

      // Допускаем максимум два пропущенных слова, но не разрешаем
      // бесконтрольно перескакивать по тексту.
      for (let jump = 1; jump <= 2; jump += 1) {
        const next = candidateIndex + jump;
        if (next >= candidateTokens.length) break;

        const nextSimilarity = fuzzyTokenMatch(queryTokens[queryIndex], candidateTokens[next]);
        if (nextSimilarity >= 0.82) {
          gaps += jump;
          matched += nextSimilarity;
          candidateIndex = next + 1;
          queryIndex += 1;
          foundAhead = true;
          break;
        }
      }

      if (foundAhead) continue;

      skips += 1;
      queryIndex += 1;

      if (skips > Math.max(1, Math.floor(queryTokens.length * 0.15))) break;
      candidateIndex += 1;
    }

    const coverage = matched / queryTokens.length;
    const consumed = Math.max(1, candidateIndex - start);
    const density = matched / consumed;
    const gapPenalty = gaps / Math.max(queryTokens.length, 1);

    const score = coverage * 0.55 + density * 0.45 - gapPenalty * 0.2;
    best = Math.max(best, score);
  }

  return Math.max(0, Math.min(1, best));
}

function longestFuzzyRun(queryTokens, candidateTokens) {
  if (!queryTokens.length || !candidateTokens.length) return 0;

  let best = 0;

  // Ищем самый длинный непрерывный фрагмент запроса в тексте кандидата.
  // Разрешаем только небольшие опечатки, но не перестановку слов и не
  // произвольные пропуски: это дополнительная проверка после совпадения строк.
  for (let start = 0; start < queryTokens.length; start += 1) {
    for (let candidateStart = 0; candidateStart < candidateTokens.length; candidateStart += 1) {
      let queryIndex = start;
      let candidateIndex = candidateStart;
      let run = 0;

      while (
        queryIndex < queryTokens.length &&
        candidateIndex < candidateTokens.length
      ) {
        const similarity = fuzzyTokenMatch(
          queryTokens[queryIndex],
          candidateTokens[candidateIndex],
        );

        if (similarity < 0.82) break;

        run += 1;
        queryIndex += 1;
        candidateIndex += 1;
      }

      best = Math.max(best, run);

      if (best >= queryTokens.length - start) break;
    }

    if (best >= queryTokens.length - start) break;
  }

  return best;
}

function normalizeLyricsLines(value) {
  return String(value || "")
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => normalizeLyricsText(line))
    .filter((line) => line.length >= 2);
}

function bestLineMatch(queryLine, candidateLines) {
  const queryTokens = lyricsTokens(queryLine);
  if (queryTokens.length < 3) return 0;

  let best = 0;

  for (const candidateLine of candidateLines) {
    const candidateTokens = lyricsTokens(candidateLine);
    if (candidateTokens.length < 3) continue;

    const exact = candidateTokens.join(" ").includes(queryTokens.join(" "));
    if (exact) return 1;

    const fuzzy = fuzzySequenceScore(queryTokens, candidateTokens);

    // Не позволяем короткой строке получать высокий балл только потому,
    // что в ней встретились отдельные похожие слова.
    const lengthRatio = Math.min(queryTokens.length, candidateTokens.length) /
      Math.max(queryTokens.length, candidateTokens.length);

    const score = fuzzy * 0.8 + lengthRatio * 0.2;
    best = Math.max(best, score);
  }

  return best;
}

function scorePhrase(query, lyricsText) {
  const queryLines = normalizeLyricsLines(query);
  const candidateLines = normalizeLyricsLines(lyricsText);

  if (!queryLines.length || !candidateLines.length) return 0;

  // Главный критерий: совпадают ли целые строки.
  const lineScores = queryLines.map((line) => bestLineMatch(line, candidateLines));
  const sortedLines = [...lineScores].sort((a, b) => b - a);

  const strongLines = lineScores.filter((score) => score >= 0.72).length;
  const lineCoverage = lineScores.reduce((sum, value) => sum + value, 0) / lineScores.length;

  // Проверяем порядок строк. Если несколько соседних строк из запроса
  // находятся рядом в тексте кандидата, это гораздо сильнее случайных совпадений.
  let orderedRuns = 0;
  let bestOrderedRun = 0;
  let currentRun = 0;
  let previousCandidateIndex = -2;

  for (const queryLine of queryLines) {
    let bestIndex = -1;
    let bestScore = 0;

    for (let index = 0; index < candidateLines.length; index += 1) {
      const score = bestLineMatch(queryLine, [candidateLines[index]]);
      if (score > bestScore) {
        bestScore = score;
        bestIndex = index;
      }
    }

    if (bestScore >= 0.72 && bestIndex === previousCandidateIndex + 1) {
      currentRun += bestScore;
    } else if (bestScore >= 0.72) {
      currentRun = bestScore;
    } else {
      currentRun = 0;
    }

    bestOrderedRun = Math.max(bestOrderedRun, currentRun);
    previousCandidateIndex = bestIndex;
  }

  if (strongLines === 0) return 0;

  let score = lineCoverage * 55;
  score += (strongLines / queryLines.length) * 30;
  score += Math.min(15, bestOrderedRun * 5);

  // Один совпавший кусок не должен конкурировать с целым куплетом.
  if (queryLines.length >= 3 && strongLines === 1) score *= 0.55;
  if (queryLines.length >= 5 && strongLines < Math.ceil(queryLines.length * 0.4)) score *= 0.7;

  return Math.min(100, score);
}

function scoreLyricsMatch(item, query) {
  const candidateLyrics = [
    item?.plainLyrics || "",
    item?.syncedLyrics || "",
  ].filter(Boolean).join("\n");

  if (!candidateLyrics) return 0;

  const queryLines = normalizeLyricsLines(query);
  if (queryLines.length === 0) return 0;

  const fullScore = scorePhrase(query, candidateLyrics);

  // Дополнительная проверка длинного непрерывного фрагмента.
  const queryTokens = lyricsTokens(query);
  const candidateTokens = lyricsTokens(candidateLyrics);
  const fuzzyRun = longestFuzzyRun(queryTokens, candidateTokens);
  const runRatio = fuzzyRun / Math.max(queryTokens.length, 1);

  let score = fullScore * 0.8;

  // Непрерывность помогает только после того, как строки уже совпали.
  if (runRatio >= 0.85) score += 20;
  else if (runRatio >= 0.7) score += 12;
  else if (runRatio >= 0.55) score += 6;

  return Math.min(100, score);
}

function splitLyricsQuery(query) {
  const lines = String(query || "")
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => lyricsTokens(line).length >= 3);

  if (!lines.length) return [];

  const phrases = [];

  // Сначала ищем целые строки. Это важно: LRCLIB получает контекст,
  // а не россыпь отдельных слов.
  for (const line of lines) {
    const tokens = lyricsTokens(line);
    if (tokens.length >= 3) {
      phrases.push(tokens.join(" "));
    }
  }

  // Затем соседние строки. Они хорошо идентифицируют конкретный куплет.
  for (let i = 0; i < lines.length - 1; i += 1) {
    const tokens = lyricsTokens(lines[i] + " " + lines[i + 1]);
    if (tokens.length >= 6) phrases.push(tokens.slice(0, 18).join(" "));
  }

  // Для очень длинных строк делаем умеренно короткие окна.
  for (const line of lines) {
    const tokens = lyricsTokens(line);
    if (tokens.length > 12) {
      for (let i = 0; i + 6 <= tokens.length; i += 5) {
        phrases.push(tokens.slice(i, Math.min(tokens.length, i + 8)).join(" "));
      }
    }
  }

  // Не больше нескольких наиболее характерных запросов.
  return [...new Set(phrases)].slice(0, 16);
}

function isDirectLrcLibQuery(query) {
  const normalized = String(query || "").replace(/\s+/g, " ").trim();
  if (!normalized) return false;

  const tokens = normalized.split(" ").filter(Boolean);

  // Короткий запрос без переноса строк считаем поиском по исполнителю/названию.
  // В таком случае Yandex вообще не вызывается: сначала сразу LRCLIB.
  if (!normalized.includes("\n") && tokens.length <= 8 && normalized.length <= 120) {
    return true;
  }

  return false;
}


const previewCache = new Map();
const PREVIEW_CACHE_TTL = 24 * 60 * 60 * 1000;

function normalizePreviewText(value) {
  return String(value || "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

async function findTrackPreview(artist, title) {
  const cacheKey = `${normalizePreviewText(artist)}::${normalizePreviewText(title)}`;
  const cached = previewCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const empty = { artist, title, previewUrl: null, trackUrl: null };
  if (!artist || !title) return empty;

  try {
    const url = new URL("https://itunes.apple.com/search");
    url.searchParams.set("term", `${artist} ${title}`);
    url.searchParams.set("media", "music");
    url.searchParams.set("entity", "song");
    url.searchParams.set("limit", "10");
    url.searchParams.set("country", "us");

    const response = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "Krolikov/0.3.0 (music preview lookup)" },
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) throw new Error(`iTunes Search API HTTP ${response.status}`);

    const data = await response.json();
    const wantedArtist = normalizePreviewText(artist);
    const wantedTitle = normalizePreviewText(title);
    const candidates = (Array.isArray(data.results) ? data.results : [])
      .filter((item) => item?.kind === "song" && item?.previewUrl && item?.trackViewUrl)
      .map((item) => {
        const candidateArtist = normalizePreviewText(item.artistName);
        const candidateTitle = normalizePreviewText(item.trackName);
        const titleExact = candidateTitle === wantedTitle;
        const artistExact = candidateArtist === wantedArtist;
        const titleMatch = titleExact || (wantedTitle.length > 3 && candidateTitle.includes(wantedTitle));
        const artistMatch = artistExact || candidateArtist.includes(wantedArtist) || wantedArtist.includes(candidateArtist);
        return {
          item,
          score: (titleExact ? 10 : titleMatch ? 4 : 0) + (artistExact ? 8 : artistMatch ? 3 : 0),
          titleMatch,
          artistMatch,
        };
      })
      .filter((candidate) => candidate.titleMatch && candidate.artistMatch)
      .sort((a, b) => b.score - a.score);

    const best = candidates[0]?.item;
    const result = best
      ? {
          artist,
          title,
          previewUrl: String(best.previewUrl).replace(/^http:/i, "https:"),
          trackUrl: String(best.trackViewUrl).replace(/^http:/i, "https:"),
        }
      : empty;
    previewCache.set(cacheKey, { value: result, expiresAt: Date.now() + PREVIEW_CACHE_TTL });
    return result;
  } catch (error) {
    console.warn("Не удалось найти 30-секундный фрагмент в iTunes:", error.message);
    return empty;
  }
}

app.post("/api/music/previews", async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 8) : [];
  try {
    // Ограничиваем параллельность, чтобы не создавать всплески запросов к iTunes Search API.
    const results = [];
    for (let start = 0; start < items.length; start += 2) {
      const batch = items.slice(start, start + 2);
      results.push(...await Promise.all(batch.map((item) =>
        findTrackPreview(
          String(item?.artist || "").trim(),
          String(item?.title || item?.track || "").trim(),
        )
      )));
    }
    res.json({ results });
  } catch {
    res.status(502).json({ error: "Не удалось получить музыкальные предпрослушивания" });
  }
});

app.post("/api/lyrics/artwork", async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 8) : [];
  try {
    const results = await Promise.all(items.map(async (item, index) => {
      const artist = String(item?.artist || "").trim();
      const title = String(item?.track || item?.title || "").trim();
      const album = String(item?.album || "").trim() || null;
      const artworkUrl = item?.artworkUrl || (artist && title
        ? await findArtwork(artist, title, album).catch(() => null)
        : null);
      return { index, artist, track: title, artworkUrl };
    }));
    res.json({ results });
  } catch {
    res.status(502).json({ error: "Не удалось загрузить обложки" });
  }
});

app.get("/api/lyrics/search", async (req, res) => {
  const query = String(req.query.q || "").trim();
  if (!query) return res.status(400).json({ error: "Поисковый запрос пуст" });

  try {
    if (isDirectLrcLibQuery(query)) {
      // Короткий запрос: исполнитель/название → сразу LRCLIB.
      // Yandex и Gemini здесь не используются.
      const results = await searchLrcLib(query);

      return res.json({
        yandex: null,
        results: await enrichLyricsResults(
          results
            .slice(0, 20)
            .map((item) => ({
              ...item,
              textScore: 0,
            })),
        ),
      });
    }

    // Длинный текст/фрагмент песни: Yandex определяет исполнителя
    // и точное название, после чего найденная песня отправляется в LRCLIB.
    const identified = await identifyTrackFromLyrics(query);

    // Yandex и LRCLIB возвращаются раздельно.
    // Фронтенд может показать их независимо друг от друга.
    if (!identified.artist || !identified.title || identified.confidence < 0.45) {
      return res.json({
        yandex: {
          found: Boolean(identified.found),
          artist: identified.artist || "",
          title: identified.title || "",
          confidence: identified.confidence || 0,
        },
        results: [],
      });
    }

    // Передаём результат Yandex Agent напрямую в LRCLIB:
    // сначала точное совпадение artist + title, затем поиск как fallback.
    const artist = identified.artist.trim();
    const title = identified.title.trim();
    const exact = await getLrcLibTrack(artist, title);
    const results = exact
      ? [exact]
      : await searchLrcLib(`${artist} ${title}`);

    const ranked = results
      .map((item) => ({
        ...item,
        textScore: scoreLyricsMatch(item, query),
      }))
      .sort((a, b) => {
        if (b.textScore !== a.textScore) return b.textScore - a.textScore;
        return String(a.trackName || "").localeCompare(String(b.trackName || ""));
      })
      .slice(0, 20);

    return res.json({
      yandex: {
        found: Boolean(identified.found),
        artist,
        title,
        confidence: identified.confidence,
      },
      results: await enrichLyricsResults(ranked),
    });
  } catch (error) {
    res.status(502).json({
      error: error instanceof Error
        ? error.message
        : "Поиск текста временно недоступен. Попробуйте ещё раз.",
    });
  }
});

app.post("/api/lyrics/genre", async (req, res) => {
  const genre = String(req.body?.genre || "").trim();
  if (!genre) return res.status(400).json({ error: "Жанр не указан" });

  try {
    const recommendations = await recommendTracksByGenre(genre);
    const results = [];

    for (const recommendation of recommendations.slice(0, 8)) {
      try {
        let item = await getLrcLibTrack(recommendation.artist, recommendation.title);

        if (!item) {
          const fallback = await searchLrcLib(`${recommendation.artist} ${recommendation.title}`);
          item = fallback.find((candidate) =>
            String(candidate?.artistName || "").toLowerCase() === recommendation.artist.toLowerCase()
            && String(candidate?.trackName || "").toLowerCase() === recommendation.title.toLowerCase()
          ) || null;
        }

        if (item) results.push(item);
      } catch (error) {
        // Не прерываем весь подбор из-за временного отказа LRCLIB для одной песни.
        console.warn("LRCLIB пропустил рекомендацию:", recommendation.title, error.message);
      }
    }

    return res.json({
      genre,
      recommendations,
      results: await enrichLyricsResults(results),
    });
  } catch (error) {
    return res.status(502).json({
      error: error instanceof Error ? error.message : "Не удалось подобрать песни по жанру",
    });
  }
});

app.post("/api/lyrics/similar", async (req, res) => {
  const artist = String(req.body?.artist || "").trim();
  const title = String(req.body?.title || "").trim();
  if (!title) return res.status(400).json({ error: "Название трека не передано" });

  try {
    const recommendations = await findSimilarTracksFromAgent(artist, title);
    const results = [];

    for (const recommendation of recommendations.slice(0, 8)) {
      try {
        let item = await getLrcLibTrack(recommendation.artist, recommendation.title);

        if (!item) {
          const fallback = await searchLrcLib(`${recommendation.artist} ${recommendation.title}`);
          item = fallback.find((candidate) =>
            String(candidate?.artistName || "").toLowerCase() === recommendation.artist.toLowerCase()
            && String(candidate?.trackName || "").toLowerCase() === recommendation.title.toLowerCase()
          ) || fallback[0] || null;
        }

        if (item) results.push(item);
      } catch (error) {
        // Остальные похожие треки продолжают обрабатываться.
        console.warn("LRCLIB пропустил похожий трек:", recommendation.title, error.message);
      }
    }

    return res.json({
      recommendations,
      results: await enrichLyricsResults(results),
    });
  } catch (error) {
    return res.status(502).json({
      error: error instanceof Error ? error.message : "Не удалось найти похожие треки",
    });
  }
});

app.post("/api/yandex/generative", async (req, res) => {
  const query = String(req.body?.query || "").trim();
  if (!query) return res.status(400).json({ error: "Поисковый запрос пуст" });

  try {
    const result = await generativeSearch(query);
    res.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Yandex Search API не смог сформировать ответ";
    const status = /не настроен/.test(message) ? 500 : 502;
    res.status(status).json({ error: message });
  }
});

app.post("/api/gemini/analyze", async (req, res) => {
  try {
    const result = await analyzeTrack(req.body?.track || {});
    res.json(result);
  } catch (error) {
    res.status(502).json({
      error: error instanceof Error ? error.message : "Gemini не смог проанализировать трек",
    });
  }
});

app.post("/api/recognize/file", upload.single("file"), async (req, res) => {
  if (!acoustIdKey) return res.status(500).json({ error: "ACOUSTID_CLIENT_KEY не настроен" });
  if (!req.file) return res.status(400).json({ error: "Аудиофайл не передан" });

  try {
    const results = await new Promise((resolve, reject) => {
      acoustid(req.file.path, {
        key: acoustIdKey,
        meta: "recordings+releasegroups+compress",
      }, (error, data) => error ? reject(error) : resolve(data));
    });

    const candidates = Array.isArray(results) ? results : [];
    const best = candidates
      .filter((item) => item?.recordings?.length)
      .sort((a, b) => Number(b.score || 0) - Number(a.score || 0))[0];

    const recording = best?.recordings?.[0];
    const track = mapRecording(recording);
    if (track) track.artworkUrl = await findArtwork(track.artist, track.title);

    res.json({
      track,
      score: best?.score ?? null,
      candidates: candidates.length,
    });
  } catch (error) {
    const raw = error && typeof error === "object" ? error : null;
    const apiCode = raw?.error?.code;
    const apiMessage = raw?.error?.message;

    res.status(502).json({
      error: apiCode === 4 || apiMessage === "invalid API key"
        ? "AcoustID отклонил API-ключ. Нужен Application/Client API Key, а не User API Key."
        : error instanceof Error ? error.message : "AcoustID не смог обработать файл",
    });
  } finally {
    await fs.rm(req.file.path, { force: true }).catch(() => undefined);
  }
});

const analyticsServiceUrl = (process.env.ANALYTICS_SERVICE_URL || "http://analytics:8000").replace(/\/$/, "");

async function analyticsRequest(endpoint, options = {}) {
  const response = await fetch(`${analyticsServiceUrl}${endpoint}`, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    signal: AbortSignal.timeout(5000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.detail || data.error || "Сервис музыкальной аналитики недоступен");
    error.status = response.status;
    throw error;
  }
  return data;
}

app.post("/api/analytics/events", async (req, res) => {
  const query = String(req.body?.query || "").trim();
  if (!query) return res.status(400).json({ error: "Текст запроса не передан" });
  try {
    const result = await analyticsRequest("/events", {
      method: "POST",
      body: JSON.stringify({
        query,
        event_type: String(req.body?.eventType || "search"),
        artist: req.body?.artist ? String(req.body.artist) : null,
        title: req.body?.title ? String(req.body.title) : null,
      }),
    });
    res.status(201).json(result);
  } catch (error) {
    res.status(503).json({ error: error instanceof Error ? error.message : "Ошибка аналитики" });
  }
});

app.get("/api/analytics/history", async (_req, res) => {
  try {
    res.json(await analyticsRequest("/history?limit=30"));
  } catch (error) {
    res.status(503).json({ error: error instanceof Error ? error.message : "История недоступна" });
  }
});

app.post("/api/analytics/tracks", async (req, res) => {
  const artist = String(req.body?.artist || "").trim();
  const title = String(req.body?.title || "").trim();
  if (!artist || !title) return res.status(400).json({ error: "Нужны исполнитель и название трека" });
  try {
    const result = await analyticsRequest("/tracks", {
      method: "POST",
      body: JSON.stringify({
        artist,
        title,
        album: req.body?.album ? String(req.body.album) : null,
        lyrics: String(req.body?.lyrics || "").slice(0, 50000),
        source: String(req.body?.source || "web"),
      }),
    });
    res.status(201).json(result);
  } catch (error) {
    res.status(503).json({ error: error instanceof Error ? error.message : "Не удалось сохранить трек" });
  }
});

app.post("/api/ml/similar", async (req, res) => {
  const query = String(req.body?.query || "").trim();
  if (query.length < 3) return res.status(400).json({ error: "Передайте текст не короче 3 символов" });
  try {
    res.json(await analyticsRequest("/similar", {
      method: "POST",
      body: JSON.stringify({ query, limit: Number(req.body?.limit || 5) }),
    }));
  } catch (error) {
    res.status(503).json({ error: error instanceof Error ? error.message : "ML-рекомендации недоступны" });
  }
});

const distPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
app.use(express.static(distPath));
app.use((req, res) => {
  if (req.method === "GET") return res.sendFile(path.join(distPath, "index.html"));
  res.status(404).json({ error: "Not found" });
});

app.listen(port, () => {
  console.log(`Krolikov server listening on :${port}`);
});
