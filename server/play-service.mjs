import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import yts from 'yt-search';
import ffmpeg from 'fluent-ffmpeg';
import sanitize from 'sanitize-filename';
import pLimit from 'p-limit';
import sharp from 'sharp';

const MAX_MB =
  Number(process.env.X_PLAY_MAX_MB || 25);

const MAX_DURATION =
  Number(process.env.X_PLAY_MAX_DURATION_SECONDS || 600);

const MAX_VIDEO_MB =
  Number(process.env.X_PLAY_MAX_VIDEO_MB || 100);

const TIMEOUT_MS =
  Number(process.env.X_PLAY_TIMEOUT_MS || 30000);

const CONCURRENCY =
  Number(process.env.X_PLAY_CONCURRENCY || 2);

const TMP_ROOT =
  process.env.X_PLAY_TMP_DIR ||
  path.join('data', 'tmp', 'play');

/* Persistent song cache — survives restarts, so a repeat play costs no download. */
const CACHE_ROOT =
  process.env.X_PLAY_CACHE_DIR ||
  path.join('data', 'cache', 'play');

const YTDLP_BIN =
  process.env.X_PLAY_YTDLP_BIN ||
  (process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');

/* ---- Project root (anchor for cookies.txt) ---- */
const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

/* ---- BYPASS: geo spoof country ---- */
const GEO_COUNTRY =
  process.env.X_PLAY_GEO_COUNTRY || 'US';

const limit = pLimit(Math.max(1, CONCURRENCY));

/* -------------------------------------------------------
 * Temporary + cache directories
 * ----------------------------------------------------- */
async function ensureTmpDir() {
  await fsp.mkdir(TMP_ROOT, { recursive: true });
}

async function ensureCacheDir() {
  await fsp.mkdir(CACHE_ROOT, { recursive: true });
}

/* ── Play Mode queue system ──────────────────────────────── */
const playQueue = [];
let playing = false;
let stopped = false;
/* Handle to the ffplay child currently playing, so stop() can really cancel it. */
let activePlayback = null;
const queueLimit = pLimit(Math.max(1, CONCURRENCY));

function playLog(...args) {
  console.log('[X PLAY]', ...args);
}

/* ── Queue control ────────────────────────────────────────── */
export async function playService(mode = 'normal') {
  playLog('[PLAY] Service started (mode:', mode, ')');

  await ensureTmpDir();

  if (mode === 'play') {
    playLog('[PLAY] Play Mode active — X will play your library of audio');
    stopped = false;
  }

  return {
    enqueue: async (audioEntry) => {
      playQueue.push(audioEntry);
      playLog('[QUEUE]', playQueue.length, 'tracks waiting');
      if (!playing && !stopped) {
        await processQueue();
      }
    },
    stop: () => {
      stopped = true;
      playLog('🔴 Play mode stopped — clearing queue and cancelling current track');
      if (playing) {
        playing = false;
        playQueue.length = 0;
      }
      if (activePlayback) {
        try { activePlayback.kill('SIGTERM'); } catch {}
      }
    },
    start: async () => {
      stopped = false;
      playLog('[PLAY] Play mode reactivated. Queue:', playQueue.length, 'track(s) awaiting');
      if (playQueue.length > 0) {
        await processQueue();
      }
    },
    get state() {
      return { playing, stopped, queueLength: playQueue.length };
    },
  };
}

async function processQueue() {
  if (stopped || playing) return;
  if (playQueue.length === 0) return;

  const entry = playQueue.shift();
  playing = true;
  playLog('[PLAY] ▶️ Now playing:', entry.title || 'unknown');

  try {
    await playEntry(entry);
    playing = false;
    if (!stopped && playQueue.length > 0) {
      processQueue();
    }
  } catch (error) {
    console.error('[X PLAY] Track failed:', error?.message || error);
    if (!stopped) {
      processQueue();
    }
  }
}

async function playEntry(entry) {
  const { url, isMp3, duration, title, thumbnailBuffer } = entry;

  if (isMp3) {
    const filePath = path.join(TMP_ROOT, `play_${sanitize(title || 'audio')}.mp3`);
    await fsp.writeFile(filePath, Buffer.from(entry.fileData || ''), 'binary');
    await playMp3(filePath, null, duration);
    return;
  }

  await ensureCacheDir();

  const video = await playSearch(url);
  const meta = await getMetadata(video.url);
  const thumbnail = meta?.thumbnail || video.thumbnail;
  const trackDuration = Number(meta?.duration || duration || video?.seconds || 0);
  const cachePath = cachePathFor(video);

  /* ---- 1. Cache hit — play the saved track, no download at all ---- */
  if (existsSync(cachePath)) {
    playLog(`[CACHE] Hit — playing "${video.title}" from cache`);
    await playOgg(cachePath, thumbnail, trackDuration, { keep: true });
    return;
  }

  /* ---- 2. Cache miss — download audio only, convert, promote into cache ---- */
  const jobId = `${Date.now()}_play_${sanitize(title || 'audio')}`;
  const downloadTemplate = path.join(TMP_ROOT, `${jobId}_audio.%(ext)s`);
  const coverPath = path.join(TMP_ROOT, `${jobId}_cover.jpg`);

  /* Audio-only selector: the video stream is roughly 30x larger (120 MB vs
   * 4 MB for a 4 minute track) and is discarded right after conversion. */
  await runYtdlp([
    '-f', 'bestaudio/best',
    '-o', downloadTemplate,
    '--', url
  ], { timeoutMs: Math.max(TIMEOUT_MS, 300000), label: 'play' });

  if (thumbnail) {
    await downloadThumbnail(thumbnail, coverPath);
  }

  const downloadedFile = (await fsp.readdir(TMP_ROOT)).find(
    (file) => file.startsWith(`${jobId}_audio.`)
      && !file.endsWith('.part')
      && !file.endsWith('.ytdl'),
  );
  if (!downloadedFile) throw new Error('AUDIO_UNAVAILABLE');

  const downloadedPath = path.join(TMP_ROOT, downloadedFile);
  const info = await fsp.stat(downloadedPath);
  if (info.size === 0) throw new Error('EMPTY_OUTPUT');

  /* convertToMp3 always emits Ogg/Opus (see .format('ogg') inside convertToMp3),
   * so the temp stage is a .ogg name and the cache entry keeps that extension. */
  const tempOgg = path.join(TMP_ROOT, `${jobId}_play.ogg`);

  await convertToMp3(
    downloadedPath,
    tempOgg,
    trackDuration,
    existsSync(coverPath) ? coverPath : null
  );

  /* The downloaded audio and the cover image have been consumed — drop them. */
  await fsp.unlink(downloadedPath).catch(() => {});
  await fsp.unlink(coverPath).catch(() => {});

  /* ---- 3. Promote the finished track into the cache, then play it ---- */
  let playablePath = tempOgg;
  try {
    await fsp.rename(tempOgg, cachePath);
    playLog(`[CACHE] Saved "${video.title}" to cache`);
    playablePath = cachePath;
  } catch (error) {
    /* A cache write failure must never break playback. */
    console.warn('[X PLAY] Cache write failed:', error?.message);
  }

  await playOgg(playablePath, thumbnail, trackDuration, {
    keep: playablePath === cachePath,
  });
}

/* -------------------------------------------------------
 * Ogg playback (ffplay)
 * finalOgg is already Ogg/Opus with the cover embedded by
 * convertToMp3, so ffplay only has to play it back.
 * ----------------------------------------------------- */
/* Windows can hold a file handle briefly after a child process exits, so a
 * single unlink may fail with EBUSY/EPERM — retry a few times, then give up. */
async function removeTempFile(target, attempts = 5, delayMs = 200) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      await fsp.unlink(target);
      return;
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      if (i === attempts - 1) {
        console.warn('[X PLAY] Could not remove temp file:', target, error?.code);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

function playOgg(oggPath, thumbnailHint = null, durationSec = 0, { keep = false } = {}) {
  return new Promise((resolve, reject) => {
    playLog(
      '🎧 ffplay',
      path.basename(oggPath),
      Number(durationSec) > 0 ? `(${Math.round(Number(durationSec))}s)` : '',
      thumbnailHint ? '(cover embedded)' : '',
    );

    const cmd = spawn('ffplay', [
      '-autoexit',
      '-nodisp',
      '-loglevel', 'error',
      '-i', oggPath,
    ], { windowsHide: true });

    activePlayback = cmd;

    let settled = false;

    /* Safety net: a stalled decoder must never wedge the play queue forever. */
    const seconds = Number(durationSec);
    const deadlineMs =
      (seconds > 0 ? seconds * 1000 : 15 * 60 * 1000) + 60000;
    const timer = setTimeout(() => {
      playLog('⌛ Playback timed out — killing ffplay');
      try { cmd.kill('SIGKILL'); } catch {}
    }, deadlineMs);

    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (activePlayback === cmd) activePlayback = null;
      /* ffplay has released the file — drop it unless it is a cached song. */
      if (!keep) removeTempFile(oggPath);
      if (error) reject(error);
      else resolve();
    };

    cmd.stdout.on('data', (data) => playLog('[PLAY]', data.toString().slice(0, 200)));
    cmd.stderr.on('data', (data) => console.error('[PLAY-ERR]', data.toString().slice(0, 300)));

    cmd.on('error', (err) => {
      console.error('[X PLAY] ffplay error:', err.message);
      const error = new Error(
        err?.code === 'ENOENT' ? 'FFPLAY_MISSING' : 'PLAYBACK_FAILED',
      );
      error.code = error.message;
      error.cause = err;
      finish(error);
    });

    cmd.on('close', (code, signal) => {
      if (code === 0) {
        playLog('⏹️ Play finished');
        finish();
        return;
      }
      /* Cancelled by stop() (or by a signal) is a normal outcome, not an error. */
      if (signal || stopped) {
        playLog(`⏹️ Playback cancelled (${signal || 'stopped'})`);
        finish();
        return;
      }
      finish(new Error(`Play exit code ${code}`));
    });
  });
}

async function playMp3(mp3Path, thumbnailPath, durationSec) {
  const parsedSource = path.parse(mp3Path)
  /* convertToMp3 always emits Ogg/Opus, so play from a distinct .ogg copy
   * (`path.parse` guarantees the temp name can never equal the source). */
  const tempOggPath = path.join(parsedSource.dir, `${parsedSource.name}_temp.ogg`)
  /* Only throwaway copies inside TMP_ROOT may be deleted — cached songs survive. */
  const removeSource = isInsideTmpRoot(mp3Path)

  try {
    await convertToMp3(
      mp3Path,
      tempOggPath,
      durationSec,
      thumbnailPath
    )
  } catch (error) {
    console.error('[X PLAY] FFmpeg conversion failed:', error?.message)
    await fsp.unlink(tempOggPath).catch(() => {})
    throw error
  }

  return new Promise((resolve, reject) => {
    const cmd = spawn('ffplay', [
      '-autoexit',
      '-nodisp',
      '-loglevel', 'error',
      '-i', tempOggPath,
    ], { windowsHide: true });

    cmd.stdout.on('data', d => console.log('[PLAY]', d.toString().slice(0,200)));
    cmd.stderr.on('data', d => console.error('[PLAY-ERR]', d.toString().slice(0,300)));

    cmd.on('error', (err) => {
      console.error('[X PLAY] ffplay error:', err.message);
      fsp.unlink(tempOggPath).catch(() => {})
      if (removeSource) fsp.unlink(mp3Path).catch(() => {})
      reject(err);
    });

    cmd.on('close', (code) => {
      fsp.unlink(tempOggPath).catch(() => {})
      if (removeSource) fsp.unlink(mp3Path).catch(() => {})
      if (code === 0) {
        playLog('⏹️ Play finished');
        resolve();
      } else {
        playLog(`⏹️ Play exited with code ${code}`);
        reject(new Error(`Play exit code ${code}`));
      }
    });
  });
}

async function downloadThumbnail(url, outputPath) {
  const res = await fetch(url);
  const buf = await res.arrayBuffer();
  const buffer = Buffer.from(buf);
  const image = sharp(buffer);
  await image.jpeg({ quality: 95 }).toFile(outputPath);
}

/* -------------------------------------------------------
 * Safe filenames
 * ----------------------------------------------------- */
function safeName(value) {
  const result = sanitize(String(value || 'audio'))
    .replace(/\s+/g, '_')
    .slice(0, 80);
  return result || 'audio';
}

/* -------------------------------------------------------
 * Song cache keys
 * ----------------------------------------------------- */
/* Stable cache filename for a resolved video. The videoId keeps two different
 * videos with an identical title/author (covers, remixes) from colliding, and
 * the .ogg extension matches what convertToMp3 actually produces. */
function cachePathFor(video) {
  const videoId =
    video?.videoId ||
    (video?.url?.match(/[?&]v=([^&#]+)/)?.[1]) ||
    'unknown';
  const base = safeName(
    `${video?.title || 'audio'}_${video?.author?.name || 'unknown'}`,
  );
  return path.join(CACHE_ROOT, `${base}_${safeName(videoId)}.ogg`);
}

/* True when `target` lives inside TMP_ROOT (Windows-safe prefix comparison). */
function isInsideTmpRoot(target) {
  const resolvedTarget = path.resolve(String(target));
  const resolvedRoot = path.resolve(TMP_ROOT);
  return (
    resolvedTarget === resolvedRoot ||
    resolvedTarget.startsWith(resolvedRoot + path.sep)
  );
}

/* -------------------------------------------------------
 * Generic command runner
 * ----------------------------------------------------- */
function runProcess(
  command,
  args,
  { timeoutMs = TIMEOUT_MS, cwd = process.cwd(), maxOutputBytes = 2 * 1024 * 1024 } = {}
) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let finished = false;

    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { child.kill('SIGKILL'); } catch {}
      const error = new Error('DOWNLOAD_TIMEOUT');
      error.code = 'DOWNLOAD_TIMEOUT';
      reject(error);
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (stdout.length < maxOutputBytes) {
        stdout += chunk.toString().slice(0, maxOutputBytes - stdout.length);
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderr.length < maxOutputBytes) {
        stderr += chunk.toString().slice(0, maxOutputBytes - stderr.length);
      }
    });

    child.on('error', (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error?.code === 'ENOENT') {
        const e = new Error('YTDLP_MISSING');
        e.code = 'YTDLP_MISSING';
        reject(e);
        return;
      }
      reject(error);
    });

    child.on('close', (code, signal) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);

      if (code === 0) {
        resolve({ stdout, stderr, code, signal });
        return;
      }

      const error = new Error(stderr.trim() || `Process exited with code ${code}`);
      error.code = code === 1 ? 'YTDLP_FAILED' : `YTDLP_EXIT_${code}`;
      error.exitCode = code;
      error.signal = signal;
      error.stdout = stdout;
      error.stderr = stderr;
      reject(error);
    });
  });
}

/* -------------------------------------------------------
 * BYPASS: build yt-dlp args with all the tricks
 * ----------------------------------------------------- */
/* Player-client ladder — attempt 1 uses PLAYER_CLIENT, later attempts fall back.
 * mweb is the only client that reliably accepts PO Tokens from datacenter IPs. */
const PLAYER_CLIENT = 'mweb';
const PLAYER_CLIENT_FALLBACK = 'web_safari,tv';

/* Last-resort proxy (Tailscale). Only used by the final fallback attempt —
 * routing every download through it measurably costs throughput.
 * X_PLAY_PROXY=none disables the proxy entirely; any other value replaces it. */
const PROXY_ENV = (process.env.X_PLAY_PROXY || '').trim();
const PROXY_URL = PROXY_ENV.toLowerCase() === 'none'
  ? null
  : (PROXY_ENV || 'http://100.81.205.126:8888');

/* bgutil PO Token provider (yt-dlp plugin `bgutil-ytdlp-pot-provider`) endpoint.
 * It is a separate extractor, so it needs its own --extractor-args flag. */
const BGUTIL_URL = (process.env.X_PLAY_BGUTIL_URL || 'http://127.0.0.1:4416').trim();

/* GVS PO Token handed to yt-dlp as `po_token=<client>.gvs+<token>`.
 * Some clients (mweb, android_vr) only expose formats together with a PO Token,
 * otherwise they are skipped and the download ends up empty or 403s.
 * Tokens are minted per client, so only attach it to the client it belongs to. */
const PO_TOKEN = (process.env.YOUTUBE_PO_TOKEN || '').trim();
const PO_TOKEN_CLIENT = (process.env.YOUTUBE_PO_TOKEN_CLIENT || 'android_vr').trim();

/* A GVS PO Token is only valid for the client it was minted for, and yt-dlp
 * splits po_token on commas — so attach it only when a single client is pinned
 * and that client matches the token, and skip it when no token is set. */
function buildExtractorArgs(playerClient) {
  const base = `youtube:player_client=${playerClient}`;
  const client = String(playerClient).trim();
  if (!PO_TOKEN || client.includes(',') || client !== PO_TOKEN_CLIENT) return base;
  return `${base};po_token=${client}.gvs+${PO_TOKEN}`;
}

async function buildBypassArgs(extra = [], {
  cookies = true,
  playerClient = PLAYER_CLIENT,
  proxy = null,
} = {}) {
  const args = [
    '--no-warnings',
    '--no-playlist',
    '--ignore-config',
    '--no-check-certificates',

    /* Retries — survive throttling and transient blocks */
    '--retries', '10',
    '--fragment-retries', '10',
    '--file-access-retries', '10',
    '--extractor-retries', '2',
    '--socket-timeout', '30',
    '--force-ipv4',

    /* Geo bypass */
    '--geo-bypass',
    '--geo-bypass-country', GEO_COUNTRY,

    /* Pin the YouTube player client, plus the GVS PO Token when one is set.
     * `mweb` is the client that accepts PO Tokens from datacenter IPs; the
     * fallback ladder is handled by runYtdlp(). */
    '--extractor-args', buildExtractorArgs(playerClient),

    /* The bgutil PO Token provider lives in its own extractor, so it must be a
     * separate --extractor-args flag; inside the youtube: string it is ignored. */
    '--extractor-args', `youtubepot-bgutilhttp:base_url=${BGUTIL_URL}`,
  ];

  if (proxy) {
    args.push('--proxy', proxy);
  }

  /* Pass cookies whenever cookies.txt is available. Stale cookies are the most
   * common cause of "The page needs to be reloaded", so the fallback attempts
   * in runYtdlp() deliberately run without them. */
  const cookiesPath = path.join(PROJECT_ROOT, 'cookies.txt');
  if (cookies && existsSync(cookiesPath)) {
    args.push('--cookies', cookiesPath);
  }

  return args.concat(extra);
}

/* -------------------------------------------------------
 * yt-dlp calls with bot-check fallbacks
 * ----------------------------------------------------- */
/* YouTube serves its bot page with these messages, usually because the IP is
 * flagged or because the supplied cookies are expired/invalid. */
const BOT_CHECK_MARKERS = [
  'page needs to be reloaded',
  'sign in to confirm',
  'confirm you are not a bot',
];

/* A 403 shows up when the CDN rejects the media URLs a given client handed out
 * (seen with android_vr and with tv behind the proxy). The URLs are already
 * fixed for that run, so the only cure is re-extracting with another client. */
const MEDIA_FORBIDDEN_MARKERS = [
  'http error 403',
  'error 403',
  'unable to download video data',
];

function matchesMarkers(error, markers) {
  const text = `${error?.stderr || ''} ${error?.message || ''}`.toLowerCase();
  return markers.some((marker) => text.includes(marker));
}

function isBotCheckError(error) {
  return matchesMarkers(error, BOT_CHECK_MARKERS);
}

function isMediaForbiddenError(error) {
  return matchesMarkers(error, MEDIA_FORBIDDEN_MARKERS);
}

/* A client can also offer no usable formats at all (mweb without a working PO
 * Token provider, or an incomplete signature solve). Another client may still
 * serve the track, so this is worth one more attempt. */
function isFormatUnavailableError(error) {
  return matchesMarkers(error, ['requested format is not available']);
}

/* A hung or very slow attempt must not end the request — the next attempt may
 * answer instantly (direct vs proxied differ a lot in throughput). */
function isTimeoutError(error) {
  return error?.code === 'DOWNLOAD_TIMEOUT'
    || matchesMarkers(error, ['download_timeout', 'download timeout']);
}

function makeBotCheckError(cause) {
  const error = new Error('YTDLP_BOT_CHECK');
  error.code = 'YTDLP_BOT_CHECK';
  error.stderr = cause?.stderr || '';
  return error;
}

function makeForbiddenError(cause) {
  const error = new Error('YTDLP_FORBIDDEN');
  error.code = 'YTDLP_FORBIDDEN';
  error.stderr = cause?.stderr || '';
  return error;
}

/* Runs yt-dlp and retries with the next strategy when an attempt hits the bot
 * check, a media 403, no usable formats, or the per-attempt timeout.
 * `playerClient` makes one extra attempt first with that client, ahead of the
 * PLAYER_CLIENT ladder. */
async function runYtdlp(extra, {
  timeoutMs = TIMEOUT_MS,
  label = 'yt-dlp',
  playerClient = null,
} = {}) {
  /* Direct first (fast path); the proxy is the last resort because routing
   * downloads through it costs ~3.5x throughput (measured). */
  const ladder = [
    { cookies: true, playerClient: PLAYER_CLIENT, proxy: null },
    { cookies: false, playerClient: PLAYER_CLIENT, proxy: null },
    { cookies: false, playerClient: PLAYER_CLIENT_FALLBACK, proxy: PROXY_URL },
  ];
  const attempts = playerClient
    ? [{ cookies: true, playerClient, proxy: null }, ...ladder]
    : ladder;

  let lastError = null;

  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = attempts[index];
    const args = await buildBypassArgs(extra, attempt);
    const settings =
      `cookies=${attempt.cookies} client=${attempt.playerClient}` +
      ` proxy=${attempt.proxy || 'none'}`;

    try {
      console.log(`[X PLAY] Executing (${label}, ${settings}):`, YTDLP_BIN, args.join(' '));
      return await runProcess(YTDLP_BIN, args, { timeoutMs });
    } catch (error) {
      lastError = error;

      const botCheck = isBotCheckError(error);
      const forbidden = isMediaForbiddenError(error);
      const formatUnavailable = isFormatUnavailableError(error);
      const timedOut = isTimeoutError(error);

      if (!botCheck && !forbidden && !formatUnavailable && !timedOut) throw error;
      if (index === attempts.length - 1) {
        if (botCheck) throw makeBotCheckError(error);
        if (forbidden) throw makeForbiddenError(error);
        /* No formats or a timeout on every attempt: let the caller map it. */
        throw error;
      }

      const reason = botCheck
        ? 'YouTube bot check'
        : forbidden
          ? 'media 403'
          : formatUnavailable
            ? 'no formats'
            : 'timeout';

      const next = attempts[index + 1];
      console.warn(
        `[X PLAY] ${label}: ${reason} (${settings}) — retrying with`,
        `cookies=${next.cookies} client=${next.playerClient} proxy=${next.proxy || 'none'}`,
      );
    }
  }

  throw lastError;
}

/* -------------------------------------------------------
 * Check yt-dlp
 * ----------------------------------------------------- */
async function ytdlpAvailable() {
  try {
    await runProcess(YTDLP_BIN, ['--version'], { timeoutMs: 10000 });
    return true;
  } catch {
    return false;
  }
}

/* -------------------------------------------------------
 * Check FFmpeg
 * ----------------------------------------------------- */
function ffmpegAvailable() {
  return new Promise((resolve) => {
    const child = spawn('ffmpeg', ['-version'], { windowsHide: true });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

/* -------------------------------------------------------
 * Search YouTube
 * ----------------------------------------------------- */
export async function playSearch(query) {
  const search = await yts(query);
  const videos = (search?.videos || []).filter((video) => {
    const seconds = Number(video?.seconds || 0);
    return (
      Boolean(video?.url) &&
      seconds > 0 &&
      seconds <= MAX_DURATION
    );
  });

  if (!videos.length) throw new Error('NO_RESULTS');
  return videos[0];
}

/* -------------------------------------------------------
 * Metadata extraction with bypass args
 * ----------------------------------------------------- */
async function getMetadata(url) {
  const result = await runYtdlp([
    '--dump-single-json',
    '--skip-download',
    '--',
    url,
  ], { timeoutMs: TIMEOUT_MS, label: 'metadata' });

  let data;
  try {
    data = JSON.parse(result.stdout);
  } catch {
    const error = new Error('YTDLP_METADATA_INVALID');
    error.code = 'YTDLP_METADATA_INVALID';
    throw error;
  }

  if (!data) throw new Error('AUDIO_UNAVAILABLE');
  return data;
}

/* -------------------------------------------------------
 * Download with bypass args
 * ----------------------------------------------------- */
async function downloadAudio(url, outputPath) {
  try {
    await runYtdlp([
      '-f', 'bestaudio/best',
      '--extract-audio',
      '--audio-format', 'mp3',
      '--audio-quality', '128K',
      '--no-embed-metadata',
      '--no-embed-thumbnail',
      '-o', outputPath,
      '--',
      url,
    ], {
      timeoutMs: Math.max(TIMEOUT_MS, 120000),
      label: 'audio',
    });
  } catch (error) {
    console.error('[X PLAY] Raw yt-dlp failure:', error.stderr || error.message);
    /* Every attempt failed the same way — surface the specific reason. */
    if (error?.code === 'YTDLP_BOT_CHECK' || error?.code === 'YTDLP_FORBIDDEN') throw error;
    const stderr = String(error?.stderr || '');
    const combined = (stderr + ' ' + String(error?.message || '')).toLowerCase();

    if (
      combined.includes('requested format is not available') ||
      combined.includes('format is not available') ||
      combined.includes('sign in') ||
      combined.includes('confirm you are not a bot') ||
      combined.includes('age-restricted') ||
      combined.includes('this video is not available') ||
      combined.includes('private video')
    ) {
      const e = new Error('AUDIO_UNAVAILABLE');
      e.code = 'AUDIO_UNAVAILABLE';
      throw e;
    }

    throw error;
  }
}

/* -------------------------------------------------------
 * FFmpeg fallback conversion
 * ----------------------------------------------------- */
function convertToMp3(input, output, durationSec, thumbnailPath = null) {
  return new Promise((resolve, reject) => {
    const isMp3Input = path.extname(input).toLowerCase() === '.mp3';
    const command = ffmpeg(input);

    if (isMp3Input) {
      command.audioCodec('copy');
    } else {
      command
        .audioCodec('libmp3lame')
        .audioBitrate('128k')
        .audioFrequency(44100)
        /* Loudness normalisation — every track lands at a consistent,
           WhatsApp-friendly loudness regardless of source volume. */
        .audioFilters('loudnorm=I=-16:TP=-1.5:LRA=11');
    }

    command
      .audioCodec('libopus')
      .audioBitrate('48k')
      .audioFrequency(48000)
      .audioChannels(1)
      .format('ogg')
      .on('error', reject)
      .on('end', resolve);

    if (thumbnailPath) {
      command
        .input(thumbnailPath)
        .outputOptions(
          '-map', '0:a:0',
          '-map', '1:v:0',
          '-c:v', 'mjpeg',
          '-c:a', 'copy',
          '-id3v2_version', '3',
          '-disposition:v:0', 'attached_pic',
          '-metadata:s:v:0', 'title=Album cover',
          '-metadata:s:v:0', 'comment=Cover (front)',
        );
    }

    if (!isMp3Input && durationSec && durationSec > 0) {
      command.duration(Math.min(durationSec, MAX_DURATION));
    }

    command.save(output);
  });
}

/* -------------------------------------------------------
 * Verify MP3 output
 * ----------------------------------------------------- */
async function verifyOutput(filePath) {
  const stat = await fsp.stat(filePath);
  if (!stat.isFile() || stat.size <= 0) throw new Error('EMPTY_OUTPUT');

  const maxBytes = MAX_MB * 1024 * 1024;
  if (stat.size > maxBytes) throw new Error('FILE_TOO_LARGE');
  return stat;
}

/* -------------------------------------------------------
 * Download video — highest quality MP4
 * ----------------------------------------------------- */
export async function downloadVideo(url) {
  await ensureTmpDir();

  if (!(await ytdlpAvailable())) throw new Error('YTDLP_MISSING');

  let metadata;
  try {
    metadata = await getMetadata(url);
  } catch (error) {
    console.warn('[X VIDEO] metadata error:', error?.message);
  }

  const jobId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const outputPath = path.join(TMP_ROOT, `${jobId}_video.%(ext)s`);

  await runYtdlp([
    '-f',
    'bestvideo*+bestaudio/best',
    '--merge-output-format',
    'mp4',
    '-o',
    outputPath,
    '--',
    url,
  ], { timeoutMs: Math.max(TIMEOUT_MS, 300000), label: 'video' });

  const files = await fsp.readdir(TMP_ROOT);
  const mp4File = files.find((f) => f.startsWith(jobId) && f.endsWith('.mp4'));
  if (!mp4File) throw new Error('VIDEO_NOT_FOUND');

  const finalPath = path.join(TMP_ROOT, mp4File);
  const stat = await fsp.stat(finalPath);
  if (!stat.isFile() || stat.size <= 0) throw new Error('EMPTY_OUTPUT');

  const maxBytes = MAX_VIDEO_MB * 1024 * 1024;
  if (stat.size > maxBytes) throw new Error('VIDEO_TOO_LARGE');

  const buffer = await fsp.readFile(finalPath);
  await fsp.unlink(finalPath).catch(() => {});

  return {
    buffer,
    title: metadata?.title || 'Unknown',
    duration: Number(metadata?.duration || 0),
    fileName: `${safeName(metadata?.title || 'video')}.mp4`,
    mimetype: 'video/mp4',
    size: stat.size,
  };
}

/* -------------------------------------------------------
 * Main resolver
 * ----------------------------------------------------- */
export async function playResolve(query) {
  return limit(async () => {
    await ensureTmpDir();

    if (!(await ytdlpAvailable())) throw new Error('YTDLP_MISSING');
    if (!(await ffmpegAvailable())) throw new Error('FFMPEG_MISSING');

    const video = await playSearch(query);
    const duration = Number(video?.seconds || 0);

    if (!duration || duration <= 0) throw new Error('AUDIO_UNAVAILABLE');
    if (duration > MAX_DURATION) throw new Error('FILE_TOO_LARGE');

    const jobId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const base = safeName(`${video.title}_${video.author?.name || 'unknown'}`);
    const rawPath = path.join(TMP_ROOT, `${jobId}_${base}.webm`);
    const mp3Path = path.join(TMP_ROOT, `${jobId}_${base}.mp3`);
    const coveredMp3Path = path.join(TMP_ROOT, `${jobId}_${base}_covered.mp3`);
    const thumbnailPath = path.join(TMP_ROOT, `${jobId}_${base}_cover.jpg`);

    const maxBytes = MAX_MB * 1024 * 1024;

    try {
      let metadata;
      try {
        metadata = await getMetadata(video.url);
      } catch (error) {
        console.error('[X PLAY] metadata error:', error?.message);
      }

      const actualDuration = Number(metadata?.duration || duration);
      if (actualDuration > MAX_DURATION) throw new Error('FILE_TOO_LARGE');

      let thumbnailBuffer = null;
      const thumbnailUrls = Array.from(
        new Set([metadata?.thumbnail, video.thumbnail].filter(Boolean)),
      );
      for (const thumbnailUrl of thumbnailUrls) {
        try {
          const response = await fetch(thumbnailUrl, {
            signal: AbortSignal.timeout(15000),
          });
          if (!response.ok) {
            throw new Error(`Thumbnail request failed with status ${response.status}`);
          }

          const contentLength = Number(response.headers.get('content-length') || 0);
          if (contentLength > 5 * 1024 * 1024) {
            throw new Error('Thumbnail response exceeded 5 MB');
          }

          const imageBuffer = Buffer.from(await response.arrayBuffer());
          if (!imageBuffer.length) throw new Error('Thumbnail response was empty');
          if (imageBuffer.length > 5 * 1024 * 1024) {
            throw new Error('Thumbnail response exceeded 5 MB');
          }

          thumbnailBuffer = await sharp(imageBuffer)
            .jpeg({ quality: 95 })
            .toBuffer();
          await fsp.writeFile(thumbnailPath, thumbnailBuffer, { mode: 0o600 });
          break;
        } catch (error) {
          console.warn('[X PLAY] thumbnail fetch failed:', error?.message || error);
        }
      }

      await downloadAudio(video.url, mp3Path);

      const stat = await verifyOutput(mp3Path);
      const finalMp3Path = mp3Path;

      if (stat.size > maxBytes) throw new Error('FILE_TOO_LARGE');

      const buffer = await fsp.readFile(finalMp3Path);
      if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new Error('EMPTY_OUTPUT');
      }

      return {
        buffer,
        id: video?.videoId || (video?.url?.match(/[?&]v=([^&]+)/)?.[1]) || null,
        title: metadata?.title || video.title || 'Unknown',
        artist:
          metadata?.artist ||
          metadata?.uploader ||
          video.author?.name ||
          'Unknown',
        duration: actualDuration,
        fileName: 'audio.ogg',
        mimetype: 'audio/ogg; codecs=opus',
        thumbnailBuffer,
      };
    } catch (error) {
      console.error('[X PLAY] resolver error:', error);
      throw error;
    } finally {
      await fsp.unlink(rawPath).catch(() => {});
      await fsp.unlink(mp3Path).catch(() => {});
      await fsp.unlink(coveredMp3Path).catch(() => {});
      await fsp.unlink(thumbnailPath).catch(() => {});
    }
  });
}

/* -------------------------------------------------------
 * Public configuration
 * ----------------------------------------------------- */
export const playConfig = {
  MAX_MB,
  MAX_DURATION,
  MAX_VIDEO_MB,
  TIMEOUT_MS,
  CONCURRENCY,
  YTDLP_BIN,
  GEO_COUNTRY,
  TMP_ROOT,
  CACHE_ROOT,
};