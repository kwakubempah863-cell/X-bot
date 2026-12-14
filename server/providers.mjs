import sharp from 'sharp'

/* -------------------------------------------------------------------------- */
/* Shared fetch helper                                                        */
/* -------------------------------------------------------------------------- */

const json = async (url, options = {}) => {
  const r = await fetch(url, {
    ...options,
    headers: {
      accept: 'application/json',
      ...(options.headers || {})
    }
  })

  if (!r.ok) {
    throw new Error(`Provider returned ${r.status}`)
  }

  return r.json()
}

/* -------------------------------------------------------------------------- */
/* Jikan (anime / manga)                                                      */
/* -------------------------------------------------------------------------- */

export async function animeSearch(query) {
  const q = encodeURIComponent(
    String(query || '').trim()
  )

  if (!q) throw new Error('Anime title required.')

  const d = await json(
    `https://api.jikan.moe/v4/anime?q=${q}&limit=5&sfw=true`
  )

  return (d.data || []).map((x) => ({
    id: x.mal_id,
    title: x.title,
    score: x.score,
    status: x.status,
    episodes: x.episodes,
    image: x.images?.jpg?.image_url,
    synopsis: x.synopsis
  }))
}

/* -------------------------------------------------------------------------- */
/* Anime quotes                                                               */
/* -------------------------------------------------------------------------- */

export async function animeQuote() {
  const d = await json(
    'https://animechan.io/api/v1/quotes/random'
  )

  const q = d?.[0] || d

  return q
    ? `“${q.quote}”\n— ${q.character || 'Unknown'} (${q.anime || 'Anime'})`
    : 'No quote available.'
}

/* -------------------------------------------------------------------------- */
/* GIPHY                                                                      */
/* -------------------------------------------------------------------------- */

export async function giphySearch(query) {
  const key = process.env.GIPHY_API_KEY

  if (!key) {
    throw new Error('GIPHY_API_KEY is not configured.')
  }

  const q = encodeURIComponent(
    String(query || '').trim()
  )

  const d = await json(
    `https://api.giphy.com/v1/gifs/search?api_key=${encodeURIComponent(
      key
    )}&q=${q}&limit=8&rating=pg-13`
  )

  return (d.data || [])
    .map((x) => x.images?.original?.url)
    .filter(Boolean)
}

export async function giphyRandom(
  query,
  { limit = 25, rating = 'pg-13' } = {}
) {
  const key = process.env.GIPHY_API_KEY

  if (!key) {
    throw new Error('GIPHY_API_KEY is not configured.')
  }

  const q = encodeURIComponent(
    String(query || '').trim()
  )

  if (!q) {
    throw new Error('GIPHY query required.')
  }

  const response = await json(
    `https://api.giphy.com/v1/gifs/search?api_key=${encodeURIComponent(
      key
    )}&q=${q}&limit=${limit}&rating=${rating}&lang=en`,
    { signal: AbortSignal.timeout(15000) }
  )

  const rows = response.data || []

  if (!rows.length) return null

  const pick =
    rows[Math.floor(Math.random() * rows.length)]

  const images = pick.images || {}

  return (
    images.downsized_medium?.url ||
    images.downsized?.url ||
    images.original?.url ||
    images.fixed_height?.url ||
    null
  )
}

/* -------------------------------------------------------------------------- */
/* NekosBest                                                                  */
/* -------------------------------------------------------------------------- */

export async function nekosRandom(category) {
  const endpoint = String(category || '')
    .trim()
    .toLowerCase()

  if (!endpoint) return null

  const base = String(
    process.env.NEKOSBEST_BASE_URL ||
      'https://nekos.best/api/v2'
  ).replace(/\/+$/, '')

  const timeoutMs = Number(
    process.env.NEKOSBEST_TIMEOUT_MS || 8000
  )

  const controller = new AbortController()

  const timer = setTimeout(
    () => controller.abort(),
    timeoutMs
  )

  try {
    const response = await fetch(
      `${base}/${encodeURIComponent(endpoint)}`,
      {
        signal: controller.signal,
        headers: {
          accept: 'application/json'
        }
      }
    )

    if (!response.ok) return null

    const data = await response.json()

    const rows = Array.isArray(data?.results)
      ? data.results
      : []

    if (!rows.length) return null

    const pick =
      rows[
        Math.floor(Math.random() * rows.length)
      ]

    return pick?.url || null
  } catch (error) {
    console.warn(
      `[X NEKOS] nekosRandom(${endpoint}) failed:`,
      error?.message || error
    )

    return null
  } finally {
    clearTimeout(timer)
  }
}

/* -------------------------------------------------------------------------- */
/* Lyrics (lyrics.ovh)                                                        */
/* -------------------------------------------------------------------------- */

export async function lyricsSearch(query) {
  const q = String(query || '').trim()
  if (!q) return null

  const attempts = []

  /* -------------------------------------------
   * 1) Ask lyrics.ovh's suggest endpoint.
   *    It resolves artist + title for popular songs.
   * ----------------------------------------- */
  try {
    const url =
      `https://api.lyrics.ovh/suggest/${encodeURIComponent(q)}`
    const res = await fetch(url, {
      headers: { accept: 'application/json' }
    })
    if (res.ok) {
      const data = await res.json()
      const top = data?.data?.[0]
      if (top?.artist?.name && top?.title) {
        attempts.push({
          artist: top.artist.name,
          title: top.title
        })
      }
    }
  } catch (error) {
    console.warn('[X LYRICS] suggest failed:', error?.message || error)
  }

  /* -------------------------------------------
   * 2) Manual parse — try BOTH orders.
   *    "Artist - Title" AND "Title - Artist".
   *    lyrics.ovh will just fail if we guess wrong,
   *    so trying both costs nothing.
   * ----------------------------------------- */
  const parts = q.split(/\s*[-–—]\s*/).map((s) => s.trim())

  if (parts.length >= 2) {
    const left = parts[0]
    const right = parts.slice(1).join(' - ')

    // Order A: "Artist - Title"
    attempts.push({ artist: left, title: right })
    // Order B: "Title - Artist"
    attempts.push({ artist: right, title: left })
  } else {
    // No dash. Try the whole string as both fields.
    attempts.push({ artist: q, title: q })
  }

  /* -------------------------------------------
   * 3) Hit /v1/{artist}/{title} for each attempt.
   *    First one that returns lyrics wins.
   * ----------------------------------------- */
  for (const { artist, title } of attempts) {
    if (!artist || !title) continue

    try {
      const url =
        `https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(title)}`
      const res = await fetch(url, {
        headers: { accept: 'application/json' }
      })

      if (!res.ok) continue

      const data = await res.json()
      const lyrics = String(data?.lyrics || '').trim()

      if (!lyrics) continue

      return {
        artist: artist || 'Unknown artist',
        title: title || 'Unknown title',
        lyrics
      }
    } catch (error) {
      // Try next attempt
    }
  }

  return null
}


/* -------------------------------------------------------------------------- */
/* MangaDex — manga / manhwa / manhua                                         */
/* -------------------------------------------------------------------------- */

/*
 * MangaDex public API. No key required for reads.
 * Rate limit: ~5 req/sec per IP. We stay well under.
 *
 * Docs: https://api.mangadex.org/docs/
 */

const MANGADEX_BASE = 'https://api.mangadex.org'
const MANGADEX_UPLOADS = 'https://uploads.mangadex.org'

/*
 * Rotate User-Agents from real browser strings.
 * MangaDex requires a descriptive UA with contact info —
 * spoofed UAs get flagged. This is a real contact string.
 */
const CONTACT = process.env.MANGADEX_CONTACT || 'x-bot@example.com'

const UA_POOL = [
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Velvet-Devil/1.0 (${CONTACT})`,
  `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15 Velvet-Devil/1.0 (${CONTACT})`,
  `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36 Velvet-Devil/1.0 (${CONTACT})`
]

function headers() {
  const ua = UA_POOL[Math.floor(Math.random() * UA_POOL.length)]
  return {
    accept: 'application/json',
    'user-agent': ua,
    'accept-language': 'en-US,en;q=0.9',
    referer: 'https://mangadex.org/'
  }
}

/* Random jitter between requests — 800–2000ms */
function jitter(min = 800, max = 2000) {
  const ms = min + Math.random() * (max - min)
  return new Promise((r) => setTimeout(r, ms))
}

/*
 * Rate-limit-aware fetch with exponential backoff.
 * Retries on 429 (rate limit) and 5xx transient errors.
 */
async function safeFetch(url, { retries = 4 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15000)

    try {
      const res = await fetch(url, {
        headers: headers(),
        signal: controller.signal
      })

      clearTimeout(timer)

      if (res.status === 429) {
        const wait = Math.min(8000, 1500 * 2 ** attempt)
        console.warn(`[MANGADEX] 429 — backing off ${wait}ms`)
        await new Promise((r) => setTimeout(r, wait))
        continue
      }

      if (res.status >= 500 && res.status < 600) {
        const wait = Math.min(5000, 1000 * 2 ** attempt)
        console.warn(`[MANGADEX] ${res.status} — retry in ${wait}ms`)
        await new Promise((r) => setTimeout(r, wait))
        continue
      }

      if (!res.ok) {
        throw new Error(`MangaDex returned ${res.status}`)
      }

      return res
    } catch (error) {
      clearTimeout(timer)

      if (error?.name === 'AbortError') {
        console.warn(`[MANGADEX] timeout — attempt ${attempt + 1}`)
      }

      if (attempt === retries) {
        throw new Error(`MangaDex unreachable: ${error.message}`)
      }

      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)))
    }
  }

  throw new Error('MangaDex unreachable after retries')
}

/*
 * Search manga/manhwa/manhua by title.
 *
 * We omit `availableTranslatedLanguage[]=en` from the search
 * so the full catalog comes back. English filtering happens
 * at the chapter level, where it actually matters.
 */
export async function mangaSearch(query) {
  const q = String(query || '').trim()
  if (!q) throw new Error('Manga title required.')

  const url =
    `${MANGADEX_BASE}/manga` +
    `?title=${encodeURIComponent(q)}` +
    `&limit=10` +
    `&includes[]=cover_art` +
    `&includes[]=en` +
    `&hasAvailableChapters=true` +
    `&contentRating[]=safe` +
    `&contentRating[]=suggestive` +
    `&contentRating[]=erotica`

  const response = await safeFetch(url)
  const data = await response.json()
  const rows = data?.data || []

  if (!rows.length) return []

  return rows.map((row) => {
    const attrs = row.attributes || {}

    const title =
      attrs.title?.en ||
      Object.values(attrs.title || {})[0] ||
      'Unknown title'

    const description =
      attrs.description?.en ||
      Object.values(attrs.description || {})[0] ||
      'No description available.'

    let coverFileName = null
    for (const rel of row.relationships || []) {
      if (rel.type === 'cover_art' && rel.attributes?.fileName) {
        coverFileName = rel.attributes.fileName
        break
      }
    }

    return {
      id: row.id,
      hid: row.id,
      title,
      altTitles: (attrs.altTitles || [])
        .flatMap((entry) => Object.values(entry || {}))
        .filter(Boolean),
      description: String(description).slice(0, 500),
      status: attrs.status || 'unknown',
      year: attrs.year || null,
      cover: coverFileName
        ? `${MANGADEX_UPLOADS}/covers/${row.id}/${coverFileName}.512.jpg`
        : null,
      contentRating: attrs.contentRating || 'safe',
      tags: (attrs.tags || [])
        .map((tag) => tag.attributes?.name?.en)
        .filter(Boolean),
      source: 'mangadex'
    }
  })
}

/*
 * Fetch the English chapter list for a manga.
 *
 * Sorted ascending by chapter number so the PDF reads
 * front to back. Deduplicated by chapter number across
 * scanlation groups.
 */
export async function mangaChapters(mangaId, { limit = 500 } = {}) {
  if (!mangaId) return []

  const url =
    `${MANGADEX_BASE}/manga/${mangaId}/feed` +
    `?translatedLanguage[]=en` +
    `&order[chapter]=asc` +
    `&limit=${limit}` +
    `&includes[]=scanlation_group` +
    `&contentRating[]=safe` +
    `&contentRating[]=suggestive` +
    `&contentRating[]=erotica`

  const response = await safeFetch(url)
  const data = await response.json()
  const rows = data?.data || []

  if (!rows.length) return []

  const seen = new Set()

  return rows
    .map((row) => {
      const attrs = row.attributes || {}

      let group = null
      for (const rel of row.relationships || []) {
        if (rel.type === 'scanlation_group') {
          group = rel.attributes?.name || null
          break
        }
      }

      return {
        id: row.id,
        number: attrs.chapter ?? null,
        title: attrs.title || null,
        volume: attrs.volume || null,
        language: attrs.translatedLanguage || 'en',
        pages: attrs.pages || 0,
        group,
        publishedAt: attrs.publishAt || null
      }
    })
    .filter((ch) => {
      const key = String(ch.number ?? ch.id)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .sort((a, b) => {
      const na = parseFloat(a.number)
      const nb = parseFloat(b.number)
      if (isNaN(na) || isNaN(nb)) return 0
      return na - nb
    })
}

/*
 * Resolve page image URLs for a chapter through the
 * At-Home server. Prefers `data-saver` (compressed) to
 * keep PDF size down.
 */
export async function mangaChapterPages(chapterId) {
  if (!chapterId) return null

  const url = `${MANGADEX_BASE}/at-home/server/${chapterId}`

  const response = await safeFetch(url)
  const data = await response.json()

  const baseUrl = data?.baseUrl
  const hash = data?.chapter?.hash

  const saver = data?.chapter?.dataSaver || []
  const original = data?.chapter?.data || []

  const filenames = saver.length > 0 ? saver : original
  const quality = saver.length > 0 ? 'data-saver' : 'data'

  if (!baseUrl || !hash || !filenames.length) return null

  return filenames.map(
    (name) => `${baseUrl}/${quality}/${hash}/${name}`
  )
}

/* -------------------------------------------------------------------------- */
/* Unified metadata search                                                    */
/* -------------------------------------------------------------------------- */

export async function searchManga(query, { limit = 5 } = {}) {
  const q = String(query || '').trim()
  if (!q) return []

  try {
    const rows = await mangaSearch(q)
    const resultLimit = Math.max(
      1,
      Math.min(5, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 5)
    )

    return rows.slice(0, resultLimit).map((row) => ({
      id: row.id,
      hid: row.hid || row.id,
      source: row.source || 'mangadex',
      title: row.title || 'Unknown title',
      altTitles: row.altTitles || [],
      year: row.year || null,
      status: row.status || 'unknown',
      cover: row.cover || null,
      description: row.description || '',
      contentRating: row.contentRating || 'safe',
      tags: row.tags || []
    }))
  } catch (error) {
    console.warn('[MANGA SEARCH] MangaDex metadata search failed:', error?.message || error)
    return []
  }
}

const ANILIST_URL = 'https://graphql.anilist.co'

export async function anilistSearch(query) {
  const q = String(query || '').trim()
  if (!q) return []

  const queryText = `
    query ($q: String) {
      Page(perPage: 5) {
        media(search: $q, type: ANIME) {
          id
          title { romaji english native }
          coverImage { large }
          bannerImage
          description
          episodes
          duration
          status
          averageScore
          genres
          season
          seasonYear
          studios(isMain: true) { nodes { name } }
          trailer { id site }
        }
      }
    }
  `

  try {
    const response = await fetch(ANILIST_URL, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        query: queryText,
        variables: { q }
      }),
      signal: AbortSignal.timeout(15000)
    })

    if (!response.ok) {
      throw new Error(`AniList returned ${response.status}`)
    }

    const data = await response.json()

    return (data?.data?.Page?.media || []).map((media) => {
      const trailer = media.trailer
      const trailerUrl = trailer?.id
        ? trailer.site === 'youtube'
          ? `https://www.youtube.com/watch?v=${encodeURIComponent(trailer.id)}`
          : trailer.site === 'dailymotion'
            ? `https://www.dailymotion.com/video/${encodeURIComponent(trailer.id)}`
            : null
        : null
      const description = String(media.description || '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
        .replace(/<[^>]*>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#039;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')

      return {
        id: media.id,
        title: media.title?.english || media.title?.romaji || media.title?.native || 'Unknown title',
        romaji: media.title?.romaji || '',
        english: media.title?.english || '',
        native: media.title?.native || '',
        score: media.averageScore == null ? null : media.averageScore / 10,
        status: media.status || 'Unknown',
        episodes: media.episodes,
        duration: media.duration,
        image: media.coverImage?.large || null,
        bannerImage: media.bannerImage || null,
        synopsis: description.trim(),
        year: media.seasonYear || null,
        genres: media.genres || [],
        studios: (media.studios?.nodes || []).map((studio) => studio.name),
        trailerUrl
      }
    })
  } catch (error) {
    console.warn('[ANILIST] Search failed:', error?.message || error)
    return []
  }
}

const ITUNES_BASE = 'https://itunes.apple.com'

export async function songSearch(query) {
  const q = String(query || '').trim()
  if (!q) return null

  try {
    const url =
      `${ITUNES_BASE}/search?` +
      `term=${encodeURIComponent(q)}` +
      '&media=music&entity=song&limit=1'
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(12000)
    })

    if (!response.ok) return null

    const data = await response.json()
    const hit = data?.results?.[0]

    if (!hit) return null

    const artwork100 = String(hit.artworkUrl100 || '')
    const artworkLarge = artwork100
      ? artwork100.replace('100x100', '600x600')
      : null

    return {
      title: hit.trackName || null,
      artist: hit.artistName || null,
      album: hit.collectionName || null,
      year: hit.releaseDate ? hit.releaseDate.slice(0, 4) : null,
      genre: hit.primaryGenreName || null,
      durationMs: hit.trackTimeMillis || null,
      artworkSmall: artwork100 || null,
      artworkLarge,
      previewUrl: hit.previewUrl || null,
      trackId: hit.trackId || null,
      itunesUrl: hit.trackViewUrl || null
    }
  } catch (error) {
    console.warn('[ITUNES] Song search failed:', error?.message || error)
    return null
  }
}

/* -------------------------------------------------------------------------- */
/* Suwayomi (Weeb Central) — search, chapters and page images                 */
/* -------------------------------------------------------------------------- */

/*
 * Suwayomi runs on the same host as the bot and serves the Weeb Central source.
 *
 * Verified against the running instance (and relied on below):
 *   - POST to the GraphQL endpoint answers `{ __typename }`
 *   - mangas(filter, first) -> MangaNodeList, chapters(condition, first) -> ChapterNodeList
 *   - fetchChapterPages(input: { chapterId }) returns pageCount
 *   - page images are served from
 *       /api/v1/manga/<mangaId>/chapter/<chapterNumber>/page/<index>
 *     as image/jpeg with a valid JPEG signature
 *
 * Only SUWAYOMI_URL is configurable. The source id and the query documents are
 * the verified ones, and they are intentionally not overridable: a bad env
 * value must not be able to silently replace a working query.
 */

const SUWAYOMI_DEFAULT_URL = 'http://127.0.0.1:4567'
const SUWAYOMI_ENDPOINT_CANDIDATES = ['/api/graphql', '/graphql']

/* Verified Weeb Central source id. Kept as a string: 2131019126180322627 is
 * larger than Number.MAX_SAFE_INTEGER, so Number() would corrupt it. */
const WEEB_CENTRAL_SOURCE_ID = '2131019126180322627'

const SUWAYOMI_REQUEST_TIMEOUT_MS = 15000
const SUWAYOMI_MAX_JSON_BYTES = 4 * 1024 * 1024
const SUWAYOMI_PAGE_TIMEOUT_MS = 60000
const SUWAYOMI_MAX_PAGE_BYTES = 12 * 1024 * 1024
const SUWAYOMI_MAX_TOTAL_BYTES = 320 * 1024 * 1024
const SUWAYOMI_MAX_PAGES = 1500
const SUWAYOMI_MAX_CHAPTERS = 50
const SUWAYOMI_PAGE_CONCURRENCY = 1

/* Conservative, documented budgets. Exported so callers and tests share them. */
export const SUWAYOMI_LIMITS = Object.freeze({
  requestTimeoutMs: SUWAYOMI_REQUEST_TIMEOUT_MS,
  pageTimeoutMs: SUWAYOMI_PAGE_TIMEOUT_MS,
  maxPageBytes: SUWAYOMI_MAX_PAGE_BYTES,
  maxTotalBytes: SUWAYOMI_MAX_TOTAL_BYTES,
  maxPages: SUWAYOMI_MAX_PAGES,
  maxChapters: SUWAYOMI_MAX_CHAPTERS,
  pageConcurrency: SUWAYOMI_PAGE_CONCURRENCY
})

export class SuwayomiError extends Error {
  constructor(code, message, details = null) {
    super(message)
    this.name = 'SuwayomiError'
    this.code = code
    if (details) this.details = details
  }
}

function suwayomiBase() {
  return String(process.env.SUWAYOMI_URL || SUWAYOMI_DEFAULT_URL).replace(/\/+$/, '')
}

/* String comparison only - a numeric compare would lose precision on this id. */
function isWeebCentralSource(sourceId) {
  return sourceId !== undefined && sourceId !== null &&
    String(sourceId).trim() === WEEB_CENTRAL_SOURCE_ID
}

/* Reads a body with a hard byte ceiling, so a huge or endless response cannot
 * exhaust memory. */
async function readBoundedBody(response, maxBytes) {
  const declared = Number(response.headers.get('content-length'))

  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new SuwayomiError('TOO_LARGE', 'Suwayomi response exceeded the size limit')
  }

  if (!response.body?.getReader) {
    const buffer = Buffer.from(await response.arrayBuffer())

    if (buffer.length > maxBytes) {
      throw new SuwayomiError('TOO_LARGE', 'Suwayomi response exceeded the size limit')
    }

    return buffer
  }

  const reader = response.body.getReader()
  const chunks = []
  let total = 0

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break

      total += value.byteLength

      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new SuwayomiError('TOO_LARGE', 'Suwayomi response exceeded the size limit')
      }

      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock?.()
  }

  return Buffer.concat(chunks)
}

let suwayomiEndpointCache = null

/* The GraphQL path is not part of the verified contract, so probe the usual
 * candidates once and remember which one answers a __typename query. */
async function resolveSuwayomiEndpoint() {
  if (suwayomiEndpointCache) return suwayomiEndpointCache

  const base = suwayomiBase()

  for (const path of SUWAYOMI_ENDPOINT_CANDIDATES) {
    const url = `${base}${path}`

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ query: 'query { __typename }' }),
        signal: AbortSignal.timeout(SUWAYOMI_REQUEST_TIMEOUT_MS)
      })

      if (!response.ok) continue

      const payload = await response.json().catch(() => null)

      if (payload?.data?.__typename) {
        suwayomiEndpointCache = url
        return url
      }
    } catch {
      /* try the next candidate */
    }
  }

  throw new SuwayomiError(
    'UNREACHABLE',
    `Could not reach Suwayomi at ${base}. Is the container running and SUWAYOMI_URL correct?`
  )
}

async function suwayomiGraphql(document, variables = {}) {
  if (!document || typeof document !== 'string') {
    throw new SuwayomiError('BAD_QUERY', 'Suwayomi query document is missing')
  }

  const url = await resolveSuwayomiEndpoint()
  let response

  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ query: document, variables }),
      signal: AbortSignal.timeout(SUWAYOMI_REQUEST_TIMEOUT_MS)
    })
  } catch (error) {
    throw new SuwayomiError('UNREACHABLE', 'Suwayomi did not respond in time', error?.message || null)
  }

  if (!response.ok) {
    throw new SuwayomiError('HTTP_ERROR', `Suwayomi returned ${response.status}`)
  }

  const raw = await readBoundedBody(response, SUWAYOMI_MAX_JSON_BYTES)
  let payload

  try {
    payload = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new SuwayomiError('INVALID_JSON', 'Suwayomi returned malformed JSON')
  }

  if (Array.isArray(payload?.errors) && payload.errors.length) {
    const first = payload.errors[0]
    throw new SuwayomiError(
      'GRAPHQL_ERROR',
      `Suwayomi rejected the query: ${String(first?.message || 'unknown error').slice(0, 200)}`,
      payload.errors.slice(0, 3)
    )
  }

  if (!payload || typeof payload !== 'object' || !payload.data) {
    throw new SuwayomiError('EMPTY_RESPONSE', 'Suwayomi returned no data')
  }

  return payload.data
}

/* Test/ops hook: forget the probed GraphQL endpoint. */
export function suwayomiResetCaches() {
  suwayomiEndpointCache = null
}

/* ---- verified queries ---------------------------------------------------- */

/*
 * Verified live schema:
 *   mangas(condition, filter, order, before, after, first, last, offset): MangaNodeList!
 *   chapters(condition, filter, order, before, after, first, last, offset): ChapterNodeList!
 *   MangaFilterInput.title  : StringFilterInput  (includesInsensitive verified)
 *   MangaFilterInput.sourceId: LongFilterInput   (equalTo verified)
 *   ChapterConditionInput.mangaId: Int
 *
 * fetchChapterPages is a MUTATION whose payload is { chapter, pages } - there is
 * no top-level pageCount. Page URLs come from `pages` verbatim; they are never
 * built from a chapter number (chapter 392.5 lives under /chapter/393/).
 */

const MANGA_FIELDS = 'id title description thumbnailUrl author artist status genre sourceId'
const CHAPTER_FIELDS = 'id mangaId chapterNumber name pageCount'

const SEARCH_QUERY = `
  query ($title: String!, $sourceId: LongString!, $limit: Int!) {
    mangas(
      filter: {
        title: { includesInsensitive: $title }
        sourceId: { equalTo: $sourceId }
      }
      first: $limit
    ) {
      nodes { ${MANGA_FIELDS} }
    }
  }
`

const CHAPTERS_QUERY = `
  query ($mangaId: Int!) {
    chapters(condition: { mangaId: $mangaId }, first: 2000) {
      nodes { ${CHAPTER_FIELDS} }
    }
  }
`

const FETCH_CHAPTER_PAGES_MUTATION = `
  mutation ($chapterId: Int!) {
    fetchChapterPages(input: { chapterId: $chapterId }) {
      chapter { id chapterNumber pageCount }
      pages
    }
  }
`

/* MangaNodeList / ChapterNodeList are connection shaped. A bare list is
 * tolerated, anything else is a broken response rather than silently empty. */
function rowsFromPayload(payload, field) {
  const value = payload?.[field]

  if (Array.isArray(value)) return value
  if (Array.isArray(value?.nodes)) return value.nodes
  if (Array.isArray(value?.edges)) {
    return value.edges.map((edge) => edge?.node).filter(Boolean)
  }

  throw new SuwayomiError('INVALID_RESPONSE', `Suwayomi did not return a ${field} list`)
}

function toNumber(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function absoluteCover(cover) {
  if (!cover) return null

  try {
    return new URL(String(cover), `${suwayomiBase()}/`).toString()
  } catch {
    return null
  }
}

function stripHtml(value) {
  return String(value || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function sourceLabel(row) {
  const id = row?.sourceId === undefined || row?.sourceId === null
    ? null
    : String(row.sourceId)

  if (id === WEEB_CENTRAL_SOURCE_ID) return 'Weeb Central'
  return id || 'Unknown Source'
}

/* Verified MangaType -> the shape the bot already uses (thumbnailUrl becomes
 * cover, sourceId stays a string). */
function normalizeMangaRow(row) {
  const title = String(row?.title || '').trim()
  const genre = Array.isArray(row?.genre)
    ? row.genre.map(String)
    : row?.genre
      ? [String(row.genre)]
      : []

  return {
    id: row?.id === undefined || row?.id === null ? null : String(row.id),
    title: title || 'Unknown title',
    description: stripHtml(row?.description).slice(0, 600),
    cover: absoluteCover(row?.thumbnailUrl),
    author: row?.author || null,
    artist: row?.artist || null,
    status: row?.status || null,
    genre,
    sourceId: row?.sourceId === undefined || row?.sourceId === null
      ? null
      : String(row.sourceId),
    source: sourceLabel(row)
  }
}

/* Searches Weeb Central through Suwayomi, filtered server-side by sourceId. */
export async function suwayomiSearch(query, { limit = 5 } = {}) {
  const title = String(query || '').trim()

  if (!title) throw new SuwayomiError('BAD_QUERY', 'A manga title is required.')

  const wanted = Math.max(1, Math.min(10, Math.floor(Number(limit) || 5)))

  const data = await suwayomiGraphql(SEARCH_QUERY, {
    title,
    sourceId: WEEB_CENTRAL_SOURCE_ID,
    limit: wanted
  })

  const rows = rowsFromPayload(data, 'mangas')

  return rows
    .slice(0, wanted)
    .map(normalizeMangaRow)
    .filter((row) => row.id)
    .filter((row) => isWeebCentralSource(row?.sourceId))
}

/* Chapters for one manga, ascending by chapter number, one row per number.
 * `pageCount` is passed through untouched: the live server stores -1 for
 * chapters that have not been fetched yet, and -1 must not read as "no pages". */
/* Ensures a manga is in the library and forces Suwayomi to fetch its chapters */
export async function suwayomiEnsureChapters(mangaId) {
  const id = toNumber(mangaId);
  if (!id) return;

  const ADD_MUTATION = `mutation ($id: Int!) { updateManga(input: {id: $id, patch: {inLibrary: true}}) { manga { id } } }`;
  await suwayomiGraphql(ADD_MUTATION, { id });

  const FETCH_MUTATION = `mutation ($id: Int!) { fetchMangaAndChapters(input: {id: $id, fetchManga: true, fetchChapters: true}) { manga { id } } }`;
  await suwayomiGraphql(FETCH_MUTATION, { id });

  // Give Suwayomi a brief moment to write the chapters to the database
  await new Promise(resolve => setTimeout(resolve, 2000));
}
export async function suwayomiChapters(mangaId) {
  const id = toNumber(mangaId)

  if (!id) throw new SuwayomiError('BAD_MANGA', 'A valid manga id is required.')

  const data = await suwayomiGraphql(CHAPTERS_QUERY, { mangaId: id })
  const rows = rowsFromPayload(data, 'chapters')
  const seen = new Set()

  return rows
    .map((row) => {
      const number = toNumber(row?.chapterNumber)

      return {
        id: row?.id === undefined || row?.id === null ? null : String(row.id),
        mangaId: row?.mangaId === undefined || row?.mangaId === null
          ? String(id)
          : String(row.mangaId),
        number: number === null ? null : String(row.chapterNumber).trim(),
        title: row?.name ? String(row.name) : null,
        pageCount: row?.pageCount === undefined || row?.pageCount === null
          ? null
          : toNumber(row.pageCount)
      }
    })
    .filter((chapter) => {
      if (!chapter.id || !chapter.number) return false
      if (!Number.isFinite(Number(chapter.number))) return false
      if (seen.has(chapter.number)) return false
      seen.add(chapter.number)
      return true
    })
    .sort((left, right) => Number(left.number) - Number(right.number))
}


/* ---- pages --------------------------------------------------------------- */

/* Resolves a page URL returned by the mutation against the configured base and
 * enforces the security rules: same origin, http(s), no credentials, /api path.
 * Page paths are never synthesised from a chapter number. */
export function resolveSuwayomiPageUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new SuwayomiError('BAD_PAGE', 'Suwayomi returned an empty page URL.')
  }

  const base = new URL(`${suwayomiBase()}/`)
  let url

  try {
    url = new URL(raw.trim(), base)
  } catch {
    throw new SuwayomiError('BAD_PAGE', 'Suwayomi returned a page URL that could not be parsed.')
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SuwayomiError('BAD_PAGE', `Refusing page URL with protocol ${url.protocol}.`)
  }

  if (url.protocol !== base.protocol || url.host !== base.host) {
    throw new SuwayomiError('BAD_PAGE', 'Refusing a page URL that is not served by Suwayomi.')
  }

  if (url.username || url.password) {
    throw new SuwayomiError('BAD_PAGE', 'Refusing a page URL that carries credentials.')
  }

  if (!url.pathname.startsWith('/api/')) {
    throw new SuwayomiError('BAD_PAGE', 'Refusing a page URL outside the Suwayomi API.')
  }

  return url.toString()
}

/* Runs the verified fetchChapterPages mutation and returns the page URLs it
 * hands back. A mutation failure is a hard error: no generated substitutes. */
export async function suwayomiChapterPages(chapter) {
  const chapterId = toNumber(chapter?.id)

  if (chapterId === null || !Number.isInteger(chapterId) || chapterId < 1) {
    throw new SuwayomiError('BAD_CHAPTER', 'This chapter has no usable Suwayomi id.')
  }

  const data = await suwayomiGraphql(FETCH_CHAPTER_PAGES_MUTATION, {
    chapterId: Math.trunc(chapterId)
  })

  const payload = data?.fetchChapterPages

  if (!payload || typeof payload !== 'object') {
    throw new SuwayomiError('INVALID_RESPONSE', 'Suwayomi returned no fetchChapterPages payload.')
  }

  const pageCount = toNumber(payload?.chapter?.pageCount)

  if (pageCount === null || !Number.isInteger(pageCount) || pageCount < 1) {
    throw new SuwayomiError('NO_PAGES', 'This chapter has no readable pages.')
  }

  if (pageCount > SUWAYOMI_MAX_PAGES) {
    throw new SuwayomiError(
      'TOO_LARGE',
      `This chapter has ${pageCount} pages, above the ${SUWAYOMI_MAX_PAGES} page limit.`
    )
  }

  const pages = payload?.pages

  if (!Array.isArray(pages) || !pages.length) {
    throw new SuwayomiError('NO_PAGES', 'This chapter returned no page URLs.')
  }

  if (!pages.every((page) => typeof page === 'string' && page.trim())) {
    throw new SuwayomiError('INVALID_RESPONSE', 'Suwayomi returned a malformed page list.')
  }

  if (pages.length !== pageCount) {
    throw new SuwayomiError(
      'INVALID_RESPONSE',
      `Suwayomi returned ${pages.length} page URLs but reported ${pageCount} pages.`
    )
  }

  return pages.map((page) => resolveSuwayomiPageUrl(page))
}

/* JPEG or PNG, by signature. Used to reject HTML error pages and empty bodies. */
export function imageFormatOf(buffer) {
  if (!buffer || buffer.length < 4) return null
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg'
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png'
  return null
}

/* Downloads one page with a host allow-list, timeout, size ceiling and an
 * image signature check, so a wrong response can never reach the PDF. */
export async function suwayomiFetchPage(url) {
  const safeUrl = resolveSuwayomiPageUrl(url)
  let response

  try {
    response = await fetch(safeUrl, {
      headers: { accept: 'image/*' },
      signal: AbortSignal.timeout(SUWAYOMI_PAGE_TIMEOUT_MS)
    })
  } catch (error) {
    throw new SuwayomiError(
      'PAGE_TIMEOUT',
      'Timed out while downloading a page image.',
      error?.message || null
    )
  }

  if (!response.ok) {
    throw new SuwayomiError('PAGE_HTTP', `Page request returned ${response.status}`)
  }

  const contentType = String(response.headers.get('content-type') || '').toLowerCase()

  if (!contentType.startsWith('image/')) {
    throw new SuwayomiError(
      'PAGE_CONTENT_TYPE',
      `Page did not return an image (got ${contentType || 'no content type'}).`
    )
  }

  const rawBuffer = await readBoundedBody(response, SUWAYOMI_MAX_PAGE_BYTES)
  let buffer
  let format = 'jpeg'

  try {
    // Force sharp to parse and re-encode EVERY image to JPEG.
    // This fixes corrupted images, WebP, and ensures pdf-lib gets a clean JPEG.
    buffer = await sharp(rawBuffer)
      .jpeg({ quality: 85 })
      .toBuffer()
  } catch (error) {
    console.warn('[X MANGA] Sharp conversion failed:', {
      error: error?.message || error,
      contentType,
      bufferLength: rawBuffer.length,
      preview: rawBuffer.subarray(0, 100).toString('utf8').replace(/[^\x20-\x7E]/g, '.')
    })
    throw new SuwayomiError(
      'PAGE_SIGNATURE',
      'Page data could not be converted to a valid JPEG.',
      error?.message || null
    )
  }

  return { buffer, contentType: 'image/jpeg', format }
}
