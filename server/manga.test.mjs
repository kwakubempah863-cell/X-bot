import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import sharp from 'sharp'

import {
  parseMangaSelection,
  selectMangaChapters,
  buildMangaPdf,
  handleMangaReply,
  startMangaSession,
  peekMangaSession,
  clearMangaSession,
  resetMangaSessions,
  mangaSessionCount
} from './commands.mjs'

import {
  suwayomiSearch,
  suwayomiChapters,
  suwayomiEnsureChapters,
  suwayomiChapterPages,
  suwayomiFetchPage,
  resolveSuwayomiPageUrl,
  suwayomiResetCaches,
  imageFormatOf,
  SUWAYOMI_LIMITS,
  SuwayomiError
} from './providers.mjs'

/* ---------------------------------------------------------------- selection */

test('parseMangaSelection accepts single chapters and ranges', () => {
  assert.deepEqual(parseMangaSelection('5'), { ok: true, type: 'range', from: 5, to: 5 })
  assert.deepEqual(parseMangaSelection(' 1-10 '), { ok: true, type: 'range', from: 1, to: 10 })
  assert.deepEqual(parseMangaSelection('1 - 10'), { ok: true, type: 'range', from: 1, to: 10 })
  assert.deepEqual(parseMangaSelection('1-50'), { ok: true, type: 'range', from: 1, to: 50 })
  assert.deepEqual(parseMangaSelection('cancel'), { ok: true, type: 'cancel' })
  assert.deepEqual(parseMangaSelection('CANCEL'), { ok: true, type: 'cancel' })
})

test('parseMangaSelection rejects bad input', () => {
  assert.equal(parseMangaSelection('0').ok, false)
  assert.equal(parseMangaSelection('0').reason, 'zero')
  assert.equal(parseMangaSelection('-1').ok, false)
  assert.equal(parseMangaSelection('1-0').reason, 'zero')
  assert.equal(parseMangaSelection('10-1').reason, 'reversed')
  assert.equal(parseMangaSelection('1-51').reason, 'too-many')
  assert.equal(parseMangaSelection('1.5').ok, false)
  assert.equal(parseMangaSelection('1.5').reason, 'malformed')
  assert.equal(parseMangaSelection('ch 5').reason, 'malformed')
  assert.equal(parseMangaSelection('five').reason, 'malformed')
  assert.equal(parseMangaSelection('').reason, 'empty')
  assert.equal(parseMangaSelection('1-').reason, 'malformed')
  assert.equal(parseMangaSelection('1-2-3').reason, 'malformed')
})

test('the 50 chapter ceiling is inclusive', () => {
  assert.equal(parseMangaSelection('1-50').ok, true)
  assert.equal(parseMangaSelection('2-51').ok, true)   // 50 chapters
  assert.equal(parseMangaSelection('1-51').ok, false)  // 51 chapters
  assert.equal(parseMangaSelection('51-101').ok, false)
})

test('selectMangaChapters reports missing numbers instead of skipping them', () => {
  const chapters = [
    { id: 'a', number: '3' },
    { id: 'b', number: '1' },
    { id: 'c', number: '2' },
    { id: 'd', number: 'x' }
  ]

  const all = selectMangaChapters(chapters, 1, 3)
  assert.deepEqual(all.picked.map((c) => c.id), ['b', 'c', 'a'])
  assert.deepEqual(all.missing, [])

  const gap = selectMangaChapters(chapters, 1, 5)
  assert.deepEqual(gap.picked.map((c) => c.id), ['b', 'c', 'a'])
  assert.deepEqual(gap.missing, [4, 5])

  const absent = selectMangaChapters(chapters, 9, 9)
  assert.deepEqual(absent.picked, [])
  assert.deepEqual(absent.missing, [9])
})

/* ----------------------------------------------------------------- sessions */

const groupA = { group_id: '120363000000000001@g.us' }
const groupB = { group_id: '120363000000000002@g.us' }
const userA = '233500000001@s.whatsapp.net'
const userB = '233500000002@s.whatsapp.net'

const chapterSession = (promptId) => ({
  group: groupA,
  sender: userA,
  promptId,
  stage: 'chapters',
  manga: { id: '416', title: 'Black Clover' },
  chapters: [{ id: '43', number: '1', mangaId: '416' }]
})

test('sessions are isolated per sender and per chat', () => {
  resetMangaSessions()

  try {
    startMangaSession({ ...chapterSession('P-A'), group: groupA, sender: userA })
    startMangaSession({ ...chapterSession('P-B'), group: groupA, sender: userB })
    startMangaSession({ ...chapterSession('P-C'), group: groupB, sender: userA })

    assert.equal(peekMangaSession(groupA, userA).promptId, 'P-A')
    assert.equal(peekMangaSession(groupA, userB).promptId, 'P-B')
    assert.equal(peekMangaSession(groupB, userA).promptId, 'P-C')
    assert.equal(mangaSessionCount(), 3)
  } finally {
    resetMangaSessions()
  }
})

test('a new request replaces the previous session for the same user', () => {
  resetMangaSessions()

  try {
    startMangaSession(chapterSession('old'))
    startMangaSession(chapterSession('new'))

    assert.equal(mangaSessionCount(), 1)
    assert.equal(peekMangaSession(groupA, userA).promptId, 'new')
  } finally {
    resetMangaSessions()
  }
})

test('an expired session is not usable and is dropped', () => {
  const realNow = Date.now
  resetMangaSessions()

  try {
    startMangaSession(chapterSession('stale'))
    assert.ok(peekMangaSession(groupA, userA))

    const later = realNow() + 5 * 60 * 1000 + 1
    Date.now = () => later

    assert.equal(peekMangaSession(groupA, userA), null)
    assert.equal(mangaSessionCount(), 0)
  } finally {
    Date.now = realNow
    resetMangaSessions()
  }
})

test('a session without a prompt id is refused outright', () => {
  resetMangaSessions()

  try {
    assert.equal(startMangaSession(chapterSession(null)), null)
    assert.equal(mangaSessionCount(), 0)
  } finally {
    resetMangaSessions()
  }
})


/* ------------------------------------------------------------- correlation */

const fakeRuntime = {
  safeSendMessage: async () => ({ key: { id: 'sent-message' } }),
  sendImage: async () => ({ key: { id: 'sent-image' } })
}

const replyTo = (stanzaId, text, key = { remoteJid: groupA.group_id, fromMe: false, id: 'reply-message-id', participant: userA }) => ({
  key,
  message: { extendedTextMessage: { text, contextInfo: stanzaId ? { stanzaId } : {} } }
})

test('a reply only counts when it quotes the live prompt', async () => {
  resetMangaSessions()

  try {
    startMangaSession(chapterSession('PROMPT-1'))

    /* unrelated number in the chat */
    assert.equal(await handleMangaReply({
      runtime: fakeRuntime, group: groupA, sender: userA, message: replyTo(null, '5')
    }), null)

    /* quoting something else entirely */
    assert.equal(await handleMangaReply({
      runtime: fakeRuntime, group: groupA, sender: userA, message: replyTo('OTHER', '5')
    }), null)

    /* another user's reply cannot use this session */
    assert.equal(await handleMangaReply({
      runtime: fakeRuntime, group: groupA, sender: userB, message: replyTo('PROMPT-1', '5')
    }), null)

    /* the real prompt, malformed input */
    const malformed = await handleMangaReply({
      runtime: fakeRuntime, group: groupA, sender: userA, message: replyTo('PROMPT-1', '1.5')
    })
    assert.match(malformed.text, /not a chapter selection/i)
    assert.ok(peekMangaSession(groupA, userA), 'session survives a rejected selection')
  } finally {
    resetMangaSessions()
  }
})

test('cancel clears the session and a repeated reply is ignored', async () => {
  resetMangaSessions()

  try {
    startMangaSession(chapterSession('PROMPT-2'))

    const cancelled = await handleMangaReply({
      runtime: fakeRuntime, group: groupA, sender: userA, message: replyTo('PROMPT-2', 'cancel')
    })

    assert.match(cancelled.text, /cancelled/i)
    assert.equal(mangaSessionCount(), 0)

    /* nothing left to match, so the same reply is inert */
    assert.equal(await handleMangaReply({
      runtime: fakeRuntime, group: groupA, sender: userA, message: replyTo('PROMPT-2', 'cancel')
    }), null)
  } finally {
    resetMangaSessions()
  }
})

test('missing chapters are reported and the session stays open', async () => {
  resetMangaSessions()

  try {
    startMangaSession(chapterSession('PROMPT-3'))

    const result = await handleMangaReply({
      runtime: fakeRuntime, group: groupA, sender: userA, message: replyTo('PROMPT-3', '1-3')
    })

    assert.match(result.text, /Not available on Weeb Central/)
    assert.match(result.text, /2, 3/)
    assert.ok(peekMangaSession(groupA, userA))
  } finally {
    resetMangaSessions()
  }
})

test('a reply without a complete message or key is left alone', async () => {
  resetMangaSessions()

  try {
    startMangaSession(chapterSession('PROMPT-4'))

    /* missing the message key entirely */
    assert.equal(await handleMangaReply({
      runtime: fakeRuntime,
      group: groupA,
      sender: userA,
      message: { message: { extendedTextMessage: { text: 'cancel', contextInfo: { stanzaId: 'PROMPT-4' } } } }
    }), null)

    /* keyed but missing the message body */
    assert.equal(await handleMangaReply({
      runtime: fakeRuntime,
      group: groupA,
      sender: userA,
      message: { key: { remoteJid: groupA.group_id, fromMe: false, id: 'reply-message-id', participant: userA } }
    }), null)

    assert.ok(peekMangaSession(groupA, userA), 'session survives unrelated replies')
  } finally {
    resetMangaSessions()
  }
})

/* --------------------------------------------------------------------- PDF */

const pngOf = (width, height = 20) =>
  sharp({ create: { width, height, channels: 3, background: '#ffffff' } }).png().toBuffer()

const jpgOf = (width, height = 20) =>
  sharp({ create: { width, height, channels: 3, background: '#ffffff' } }).jpeg().toBuffer()

const singleChapter = { id: '43', number: '1', mangaId: '416' }

test('one chapter of JPEG pages produces an ordered, valid PDF', async () => {
  const buffers = [await jpgOf(10), await jpgOf(11), await jpgOf(12)]

  const result = await buildMangaPdf({
    manga: { title: 'Black Clover' },
    chapters: [singleChapter],
    pageResolver: async () => ['0', '1', '2'],
    pageDownloader: async (url) => ({ buffer: buffers[Number(url)], format: 'jpeg' })
  })

  assert.equal(result.pageCount, 3)
  assert.equal(result.chapterCount, 1)
  assert.equal(result.buffer.subarray(0, 5).toString('latin1'), '%PDF-')

  const { PDFDocument } = await import('pdf-lib')
  const loaded = await PDFDocument.load(result.buffer)
  const widths = loaded.getPages().map((page) => Math.round(page.getWidth()))

  assert.deepEqual(widths, [10, 11, 12], 'page order must match the source order')
})

test('multiple chapters keep page order and get a divider each', async () => {
  const jpg = {
    a0: await jpgOf(10), a1: await jpgOf(11),
    b0: await jpgOf(20), b1: await jpgOf(21)
  }

  const result = await buildMangaPdf({
    manga: { title: 'Black Clover' },
    chapters: [singleChapter, { id: '44', number: '2', mangaId: '416' }],
    pageResolver: async (chapter) => (chapter.number === '1' ? ['a0', 'a1'] : ['b0', 'b1']),
    pageDownloader: async (url) => ({ buffer: jpg[url], format: 'jpeg' })
  })

  assert.equal(result.pageCount, 4)
  assert.equal(result.chapterCount, 2)

  const { PDFDocument } = await import('pdf-lib')
  const loaded = await PDFDocument.load(result.buffer)
  const widths = loaded.getPages().map((page) => Math.round(page.getWidth()))

  /* divider, ch1 p1, ch1 p2, divider, ch2 p1, ch2 p2 */
  assert.deepEqual(widths, [595, 10, 11, 595, 20, 21])
})

test('PNG pages are supported', async () => {
  const buffers = [await pngOf(30), await pngOf(31)]

  const result = await buildMangaPdf({
    manga: { title: 'Solo Leveling' },
    chapters: [{ id: '1', number: '1', mangaId: '9' }],
    pageResolver: async () => ['0', '1'],
    pageDownloader: async (url) => ({ buffer: buffers[Number(url)], format: 'png' })
  })

  assert.equal(result.pageCount, 2)
})

test('a failed page download aborts the export instead of shipping a partial PDF', async () => {
  await assert.rejects(
    () => buildMangaPdf({
      manga: { title: 'X' },
      chapters: [singleChapter],
      pageResolver: async () => ['ok', 'boom'],
      pageDownloader: async (url) => {
        if (url === 'boom') throw new SuwayomiError('PAGE_HTTP', 'Page request returned 500')
        return { buffer: await jpgOf(10), format: 'jpeg' }
      }
    }),
    (error) => error.code === 'PAGE_HTTP'
  )
})

test('an unreadable image aborts the export', async () => {
  await assert.rejects(
    () => buildMangaPdf({
      manga: { title: 'X' },
      chapters: [singleChapter],
      pageResolver: async () => ['bad'],
      pageDownloader: async () => ({ buffer: Buffer.from('not an image'), format: 'jpeg' })
    }),
    (error) => error.code === 'PAGE_SIGNATURE'
  )
})

test('empty page lists and empty chapter lists are rejected', async () => {
  await assert.rejects(
    () => buildMangaPdf({
      manga: { title: 'X' },
      chapters: [singleChapter],
      pageResolver: async () => [],
      pageDownloader: async () => ({ buffer: await jpgOf(10), format: 'jpeg' })
    }),
    (error) => error.code === 'NO_PAGES'
  )

  await assert.rejects(
    () => buildMangaPdf({
      manga: { title: 'X' },
      chapters: [],
      pageResolver: async () => [],
      pageDownloader: async () => ({ buffer: Buffer.alloc(0), format: 'jpeg' })
    }),
    (error) => error.code === 'NO_CHAPTERS'
  )
})

test('the page ceiling aborts a runaway export', async () => {
  await assert.rejects(
    () => buildMangaPdf({
      manga: { title: 'X' },
      chapters: [{ id: '1', number: '1', mangaId: '1' }],
      pageResolver: async () => ['0', '1', '2'],
      pageDownloader: async () => ({ buffer: await jpgOf(10), format: 'jpeg' }),
      limits: { ...SUWAYOMI_LIMITS, maxPages: 2 }
    }),
    (error) => error.code === 'TOO_LARGE'
  )
})

test('imageFormatOf only accepts real JPEG and PNG signatures', async () => {
  assert.equal(imageFormatOf(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpeg')
  assert.equal(imageFormatOf(Buffer.from([0x89, 0x50, 0x4e, 0x47])), 'png')
  assert.equal(imageFormatOf(Buffer.from('<html>')), null)
  assert.equal(imageFormatOf(Buffer.alloc(0)), null)
})

test('page URLs are taken from the server, never built from a chapter number', () => {
  process.env.SUWAYOMI_URL = 'http://127.0.0.1:4567'

  try {
    /* relative URL from the payload is resolved against the base */
    assert.equal(
      resolveSuwayomiPageUrl('/api/v1/manga/416/chapter/393/page/0'),
      'http://127.0.0.1:4567/api/v1/manga/416/chapter/393/page/0'
    )

    /* absolute URL on the same origin is accepted */
    assert.equal(
      resolveSuwayomiPageUrl('http://127.0.0.1:4567/api/v1/manga/416/chapter/1/page/56'),
      'http://127.0.0.1:4567/api/v1/manga/416/chapter/1/page/56'
    )

    assert.throws(() => resolveSuwayomiPageUrl(''), (error) => error.code === 'BAD_PAGE')
    assert.throws(() => resolveSuwayomiPageUrl(null), (error) => error.code === 'BAD_PAGE')
  } finally {
    delete process.env.SUWAYOMI_URL
  }
})


/* ---------------------------------------------------------------- provider */
/* Mock Suwayomi answering the verified schema shape:
 *   mangas(filter: { title, sourceId: { equalTo } }, first: $limit) { nodes {...} }
 *   chapters(condition: { mangaId }, first: 2000) { nodes {...} }
 *   mutation fetchChapterPages(input: { chapterId }) { chapter {...} pages }
 */

const WEEB_SOURCE = '2131019126180322627'

const node = (overrides = {}) => ({
  id: 416,
  title: 'Black Clover',
  description: '<p>A boy without magic.</p>',
  thumbnailUrl: '/api/v1/manga/416/thumbnail',
  author: 'Yuki Tabata',
  artist: 'Yuki Tabata',
  status: 'ONGOING',
  genre: ['Action', 'Fantasy'],
  sourceId: WEEB_SOURCE,
  ...overrides
})

const searchPayload = (nodes) => ({ data: { mangas: { nodes } } })

/* Relative URLs, exactly like the live server returns them. */
const pagesPayload = ({ id, chapterNumber, pageCount, urlChapter }) => ({
  data: {
    fetchChapterPages: {
      chapter: { id, chapterNumber, pageCount },
      pages: Array.from({ length: pageCount }, (_, index) =>
        `/api/v1/manga/416/chapter/${urlChapter}/page/${index}`)
    }
  }
})

const chapterOnePages = () =>
  pagesPayload({ id: 43, chapterNumber: 1, pageCount: 57, urlChapter: 1 })

const fractionalPages = () =>
  pagesPayload({ id: 435, chapterNumber: 392.5, pageCount: 14, urlChapter: 393 })

const chaptersPayload = (nodes) => ({ data: { chapters: { nodes } } })

const pageJpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#fff' } })
  .jpeg()
  .toBuffer()

const mockState = {
  search: searchPayload([node(), node({ id: 900, title: 'Other source', sourceId: '999999999999999999' })]),
  chapters: chaptersPayload([
    { id: 43, mangaId: 416, chapterNumber: 1, name: 'Ch 1', pageCount: 57 },
    { id: 435, mangaId: 416, chapterNumber: 392.5, name: 'Ch 392.5', pageCount: -1 },
    { id: 44, mangaId: 416, chapterNumber: 2, name: 'Ch 2', pageCount: 18 },
    { id: 99, mangaId: 416, chapterNumber: 2, name: 'Ch 2 dup', pageCount: 18 },
    { id: null, mangaId: 416, chapterNumber: 3, name: 'broken', pageCount: 1 }
  ]),
  pages: chapterOnePages(),
  pageContentType: 'image/jpeg',
  pageBody: pageJpeg,
  pageStatus: 200,
  queries: [],
  variables: []
}

const mockServer = createServer((request, response) => {
  const send = (status, body, type = 'application/json') => {
    response.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body) })
    response.end(body)
  }

  if (request.method === 'GET') {
    response.writeHead(mockState.pageStatus, {
      'content-type': mockState.pageContentType,
      'content-length': mockState.pageBody.length
    })
    response.end(mockState.pageBody)
    return
  }

  let raw = ''
  request.on('data', (chunk) => { raw += chunk })
  request.on('end', () => {
    let payload = {}
    try { payload = JSON.parse(raw) } catch { /* ignore */ }

    const query = String(payload.query || '')
    mockState.queries.push(query)
    mockState.variables.push(payload.variables || {})

    if (query.includes('__typename')) {
      send(200, JSON.stringify({ data: { __typename: 'Query' } }))
      return
    }

    if (query.includes('fetchChapterPages')) {
      send(200, JSON.stringify(mockState.pages))
      return
    }

    if (query.includes('mangas(')) {
      send(200, JSON.stringify(mockState.search))
      return
    }

    if (query.includes('chapters(')) {
      send(200, JSON.stringify(mockState.chapters))
      return
    }

    send(200, JSON.stringify({ data: {} }))
  })
})

await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve))
const mockBase = `http://127.0.0.1:${mockServer.address().port}`

after(() => new Promise((resolve) => mockServer.close(resolve)))

function useMock() {
  process.env.SUWAYOMI_URL = mockBase
  mockState.search = searchPayload([node(), node({ id: 900, title: 'Other source', sourceId: '999999999999999999' })])
  mockState.chapters = chaptersPayload([
    { id: 43, mangaId: 416, chapterNumber: 1, name: 'Ch 1', pageCount: 57 },
    { id: 435, mangaId: 416, chapterNumber: 392.5, name: 'Ch 392.5', pageCount: -1 },
    { id: 44, mangaId: 416, chapterNumber: 2, name: 'Ch 2', pageCount: 18 },
    { id: 99, mangaId: 416, chapterNumber: 2, name: 'Ch 2 dup', pageCount: 18 },
    { id: null, mangaId: 416, chapterNumber: 3, name: 'broken', pageCount: 1 }
  ])
  mockState.pages = chapterOnePages()
  mockState.pageContentType = 'image/jpeg'
  mockState.pageBody = pageJpeg
  mockState.pageStatus = 200
  mockState.queries = []
  mockState.variables = []
  suwayomiResetCaches()
}

const lastQuery = () => mockState.queries[mockState.queries.length - 1] || ''
const lastVariables = () => mockState.variables[mockState.variables.length - 1] || {}


/* -------------------------------------------------------------- search */

test('search sends the verified query with server-side source filtering', async () => {
  useMock()

  await suwayomiSearch('Black Clover')

  const query = lastQuery()

  assert.match(query, /mangas\(/)
  assert.match(query, /title: \{ includesInsensitive: \$title \}/)
  assert.match(query, /sourceId: \{ equalTo: \$sourceId \}/)
  assert.match(query, /first: \$limit/)
  assert.match(query, /nodes \{ id title description thumbnailUrl author artist status genre sourceId \}/)
  assert.match(query, /query \(\$title: String!, \$sourceId: LongString!, \$limit: Int!\)/)
  assert.match(query, /mangas\(\s*filter: \{[\s\S]*?\}\s*first: \$limit\s*\)/)
})

test('search passes the source id as an exact LongString, not a number', async () => {
  useMock()

  await suwayomiSearch('Black Clover')

  const variables = lastVariables()

  assert.equal(typeof variables.sourceId, 'string')
  assert.equal(variables.sourceId, '2131019126180322627')
  assert.equal(variables.sourceId.length, 19)
  assert.equal(variables.title, 'Black Clover')
})

test('search does not over-fetch: limit is the requested count', async () => {
  useMock()

  await suwayomiSearch('Black Clover', { limit: 3 })

  assert.equal(lastVariables().limit, 3)

  useMock()
  await suwayomiSearch('Black Clover', { limit: 99 })
  assert.equal(lastVariables().limit, 10, 'the limit is bounded')
})

test('search maps thumbnailUrl to cover and keeps the metadata', async () => {
  useMock()

  const [row] = await suwayomiSearch('Black Clover')

  assert.equal(row.id, '416')
  assert.equal(row.title, 'Black Clover')
  assert.equal(row.cover, `${mockBase}/api/v1/manga/416/thumbnail`)
  assert.equal(row.description, 'A boy without magic.')
  assert.equal(row.author, 'Yuki Tabata')
  assert.equal(row.artist, 'Yuki Tabata')
  assert.equal(row.status, 'ONGOING')
  assert.deepEqual(row.genre, ['Action', 'Fantasy'])
  assert.equal(row.sourceId, WEEB_SOURCE)
  assert.equal(row.source, 'Weeb Central')
})

test('a returned record from another source is never presented', async () => {
  useMock()

  const rows = await suwayomiSearch('Black Clover')

  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, '416')
  assert.ok(rows.every((row) => row.sourceId === WEEB_SOURCE))
})

test('an empty search returns an empty list', async () => {
  useMock()
  mockState.search = searchPayload([])

  assert.deepEqual(await suwayomiSearch('nothing here'), [])
})

test('a GraphQL error surfaces as GRAPHQL_ERROR', async () => {
  useMock()
  mockState.search = { errors: [{ message: 'Cannot query field "nope"' }] }

  await assert.rejects(
    () => suwayomiSearch('x'),
    (error) => error instanceof SuwayomiError && error.code === 'GRAPHQL_ERROR'
  )
})

test('a malformed search payload is rejected rather than treated as empty', async () => {
  useMock()
  mockState.search = { data: { mangas: null } }

  await assert.rejects(
    () => suwayomiSearch('x'),
    (error) => error.code === 'INVALID_RESPONSE'
  )
})

/* ------------------------------------------------------------ chapters */

test('chapters use the verified condition query', async () => {
  useMock()

  await suwayomiChapters(416)

  const query = lastQuery()

  assert.match(query, /chapters\(condition: \{ mangaId: \$mangaId \}, first: 2000\)/)
  assert.match(query, /nodes \{ id mangaId chapterNumber name pageCount \}/)
  assert.equal(lastVariables().mangaId, 416)
})

test('chapter initialization sends the required fetchManga and fetchChapters fields', async () => {
  useMock()

  await suwayomiEnsureChapters(416)

  const queries = mockState.queries
  const variables = mockState.variables

  const libraryIdx = queries.findIndex((queryEntry) => queryEntry.includes('updateManga'))
  const fetchIdx = queries.findIndex((queryEntry) => queryEntry.includes('fetchMangaAndChapters'))

  assert.ok(libraryIdx !== -1, 'the library update mutation must be sent')
  assert.ok(fetchIdx !== -1, 'the chapter fetch mutation must be sent')
  assert.ok(libraryIdx < fetchIdx, 'library update must run before chapter fetching')

  assert.match(queries[fetchIdx], /fetchManga: true/)
  assert.match(queries[fetchIdx], /fetchChapters: true/)

  assert.equal(variables[fetchIdx].id, 416, 'the fetch mutation receives the manga id')
  assert.equal(variables[libraryIdx].id, 416, 'the library update receives the manga id')
})

test('chapters keep fractional numbers and never treat -1 as zero pages', async () => {
  useMock()

  const chapters = await suwayomiChapters(416)

  assert.deepEqual(chapters.map((chapter) => chapter.id), ['43', '44', '435'])
  assert.deepEqual(chapters.map((chapter) => chapter.number), ['1', '2', '392.5'])

  const fractional = chapters.find((chapter) => chapter.number === '392.5')
  assert.equal(fractional.id, '435')
  assert.equal(fractional.pageCount, -1, 'the stored -1 sentinel is preserved as-is')
})

test('an invalid manga id is refused before any request', async () => {
  useMock()

  await assert.rejects(() => suwayomiChapters('abc'), (error) => error.code === 'BAD_MANGA')
  assert.equal(mockState.queries.length, 0, 'no request should have been made')
})


/* ------------------------------------------------------------- mutation */

test('page retrieval uses the verified mutation', async () => {
  useMock()

  await suwayomiChapterPages({ id: '43', number: '1', mangaId: '416' })

  const query = lastQuery()

  assert.match(query, /^\s*mutation/, 'the operation must be a mutation')
  assert.doesNotMatch(query, /^\s*query/)
  assert.match(query, /mutation \(\$chapterId: Int!\)/)
  assert.match(query, /fetchChapterPages\(input: \{ chapterId: \$chapterId \}\)/)
  assert.match(query, /chapter \{ id chapterNumber pageCount \}/)
  assert.match(query, /pages/)
  assert.equal(lastVariables().chapterId, 43)
})

test('chapter 1 yields 57 page URLs straight from the payload', async () => {
  useMock()

  const pages = await suwayomiChapterPages({ id: '43', number: '1', mangaId: '416' })

  assert.equal(pages.length, 57)
  assert.equal(pages[0], `${mockBase}/api/v1/manga/416/chapter/1/page/0`)
  assert.equal(pages[56], `${mockBase}/api/v1/manga/416/chapter/1/page/56`)
})

test('fractional chapter 392.5 uses the URLs the server returned, not the number', async () => {
  useMock()
  mockState.pages = fractionalPages()

  const pages = await suwayomiChapterPages({ id: '435', number: '392.5', mangaId: '416' })

  assert.equal(pages.length, 14)
  assert.equal(pages[0], `${mockBase}/api/v1/manga/416/chapter/393/page/0`)
  assert.equal(pages[13], `${mockBase}/api/v1/manga/416/chapter/393/page/13`)
  assert.ok(
    pages.every((url) => !url.includes('/chapter/392.5/')),
    'the chapter number must never be used to build a page path'
  )
  assert.equal(lastVariables().chapterId, 435)
})

test('a chapter reported with pageCount -1 still retrieves its real pages', async () => {
  useMock()
  mockState.pages = fractionalPages()

  const chapters = await suwayomiChapters(416)
  const fractional = chapters.find((chapter) => chapter.number === '392.5')

  assert.equal(fractional.pageCount, -1)
  assert.equal((await suwayomiChapterPages(fractional)).length, 14)
})

test('missing or malformed page lists are rejected', async () => {
  useMock()
  mockState.pages = { data: { fetchChapterPages: { chapter: { id: 43, pageCount: 2 }, pages: null } } }
  await assert.rejects(() => suwayomiChapterPages({ id: '43' }), (error) => error.code === 'NO_PAGES')

  useMock()
  mockState.pages = { data: { fetchChapterPages: { chapter: { id: 43, pageCount: 2 }, pages: [] } } }
  await assert.rejects(() => suwayomiChapterPages({ id: '43' }), (error) => error.code === 'NO_PAGES')

  useMock()
  mockState.pages = { data: { fetchChapterPages: { chapter: { id: 43, pageCount: 2 }, pages: ['/api/v1/a', 42] } } }
  await assert.rejects(() => suwayomiChapterPages({ id: '43' }), (error) => error.code === 'INVALID_RESPONSE')

  useMock()
  mockState.pages = { data: { fetchChapterPages: null } }
  await assert.rejects(() => suwayomiChapterPages({ id: '43' }), (error) => error.code === 'INVALID_RESPONSE')
})

test('an inconsistent page count is rejected', async () => {
  useMock()
  mockState.pages = {
    data: { fetchChapterPages: { chapter: { id: 43, pageCount: 3 }, pages: ['/api/v1/a', '/api/v1/b'] } }
  }

  await assert.rejects(
    () => suwayomiChapterPages({ id: '43' }),
    (error) => error.code === 'INVALID_RESPONSE' && /2 page URLs but reported 3/.test(error.message)
  )
})

test('an invalid pageCount is rejected', async () => {
  for (const pageCount of [0, -1, null, 'x', 2.5]) {
    useMock()
    mockState.pages = {
      data: { fetchChapterPages: { chapter: { id: 43, pageCount }, pages: ['/api/v1/a'] } }
    }

    await assert.rejects(
      () => suwayomiChapterPages({ id: '43' }),
      (error) => error.code === 'NO_PAGES',
      `pageCount ${pageCount} must be rejected`
    )
  }
})

test('an oversized chapter is refused', async () => {
  useMock()
  mockState.pages = pagesPayload({ id: 43, chapterNumber: 1, pageCount: 5000, urlChapter: 1 })

  await assert.rejects(() => suwayomiChapterPages({ id: '43' }), (error) => error.code === 'TOO_LARGE')
})

test('mutation failures are typed', async () => {
  useMock()
  mockState.pages = { errors: [{ message: 'chapter not found' }] }
  await assert.rejects(() => suwayomiChapterPages({ id: '43' }), (error) => error.code === 'GRAPHQL_ERROR')

  useMock()
  await assert.rejects(() => suwayomiChapterPages({ id: null }), (error) => error.code === 'BAD_CHAPTER')
})


/* ------------------------------------------------------------- security */

test('page URLs from another host, protocol, credentials or path are refused', async () => {
  const cases = [
    'http://example.com/api/v1/manga/416/chapter/1/page/0',
    'https://example.com/api/v1/page/0',
    'ftp://127.0.0.1/api/v1/page/0',
    'javascript:alert(1)',
    `${mockBase.replace('http://', 'http://user:pass@')}/api/v1/manga/416/chapter/1/page/0`,
    '/etc/passwd'
  ]

  for (const raw of cases) {
    assert.throws(
      () => resolveSuwayomiPageUrl(raw),
      (error) => error.code === 'BAD_PAGE',
      `expected rejection for ${raw}`
    )
  }

  /* and the downloader applies the same rule */
  await assert.rejects(
    () => suwayomiFetchPage('http://example.com/api/v1/manga/416/chapter/1/page/0'),
    (error) => error.code === 'BAD_PAGE'
  )
})

test('a mutation returning a foreign page URL aborts the chapter', async () => {
  useMock()
  mockState.pages = {
    data: {
      fetchChapterPages: {
        chapter: { id: 43, chapterNumber: 1, pageCount: 1 },
        pages: ['http://evil.example.com/api/v1/manga/416/chapter/1/page/0']
      }
    }
  }

  await assert.rejects(() => suwayomiChapterPages({ id: '43' }), (error) => error.code === 'BAD_PAGE')
})

test('page downloads still validate status, type and signature', async () => {
  useMock()

  const ok = await suwayomiFetchPage(`${mockBase}/api/v1/manga/416/chapter/1/page/0`)
  assert.equal(ok.format, 'jpeg')
  assert.equal(ok.buffer.subarray(0, 2).toString('hex'), 'ffd8')

  mockState.pageStatus = 500
  await assert.rejects(
    () => suwayomiFetchPage(`${mockBase}/api/v1/manga/416/chapter/1/page/0`),
    (error) => error.code === 'PAGE_HTTP'
  )

  useMock()
  mockState.pageContentType = 'text/html'
  await assert.rejects(
    () => suwayomiFetchPage(`${mockBase}/api/v1/manga/416/chapter/1/page/1`),
    (error) => error.code === 'PAGE_CONTENT_TYPE'
  )

  mockState.pageContentType = 'image/jpeg'
  mockState.pageBody = Buffer.from('<html>nope</html>')
  await assert.rejects(
    () => suwayomiFetchPage(`${mockBase}/api/v1/manga/416/chapter/1/page/1`),
    (error) => error.code === 'PAGE_SIGNATURE'
  )
})
