import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { WAProto, normalizeMessageContent } from '@whiskeysockets/baileys'

import {
  installSoundStickerCodec,
  buildSoundStickerContent,
  quotedContextInfo,
  readWireFields,
  sendSoundSticker,
  resolveSoundStickerTypeAttrs,
  soundStickerHybridEnabled,
  toSoundTrack,
  prepareSoundStickerVisual,
  buildDefaultCover,
  handleSoundStickerFollowUp,
  setSoundStickerSession,
  peekSoundStickerSession,
  clearSoundStickerSession,
  soundStickerSessionCount,
  SOUND_STICKER_TTL_MS,
  VIDEO_AUDIO_MAX_SECONDS
} from './sound-sticker-service.mjs'

const zeros = (size) => new Uint8Array(size)

const STICKER_MEDIA = {
  url: 'https://mmg.whatsapp.net/sticker',
  mimetype: 'image/webp',
  fileSha256: zeros(32),
  fileEncSha256: zeros(32),
  mediaKey: zeros(32),
  directPath: '/mms/image/sticker',
  fileLength: 512,
  height: 512,
  width: 512
}

const AUDIO_MEDIA = {
  url: 'https://mmg.whatsapp.net/audio',
  mimetype: 'audio/ogg; codecs=opus',
  fileSha256: zeros(32),
  fileEncSha256: zeros(32),
  mediaKey: zeros(32),
  directPath: '/mms/audio/sound',
  fileLength: 1024,
  seconds: 4,
  ptt: false
}

function fieldNames(fields) {
  return fields.map((field) => `${field.field}:${field.wire}`)
}

test('sound sticker rides in Message.134 → Message.26 → StickerMessage.26', () => {
  installSoundStickerCodec()

  const content = buildSoundStickerContent({
    stickerMessage: STICKER_MEDIA,
    audioMessage: AUDIO_MEDIA
  })

  const encoded = Buffer.from(WAProto.Message.encode(content).finish())
  const top = readWireFields(encoded)

  assert.deepEqual(fieldNames(top), ['134:2'])

  const wrapper = readWireFields(top[0].bytes)
  assert.deepEqual(fieldNames(wrapper), ['1:2'])

  const inner = readWireFields(wrapper[0].bytes)
  assert.deepEqual(fieldNames(inner), ['26:2'])

  const sticker = readWireFields(inner[0].bytes)
  const audioField = sticker.find((field) => field.field === 26 && field.wire === 2)
  assert.ok(audioField, 'the sticker must carry the sound in field 26')

  const audio = WAProto.Message.AudioMessage.decode(audioField.bytes)
  assert.equal(audio.mimetype, 'audio/ogg; codecs=opus')
  assert.equal(audio.seconds, 4)
  assert.equal(audio.ptt, false)
})

test('the codec is idempotent and leaves ordinary messages byte-identical', () => {
  installSoundStickerCodec()
  installSoundStickerCodec()

  const encoded = Buffer.from(WAProto.Message.encode({ conversation: 'hi' }).finish())
  assert.equal(encoded.toString('hex'), '0a026869')
})

test('the sticker visual keeps its fields and its animation flag', () => {
  installSoundStickerCodec()

  const encoded = Buffer.from(WAProto.Message.encode(buildSoundStickerContent({
    stickerMessage: { ...STICKER_MEDIA, isAnimated: true },
    audioMessage: AUDIO_MEDIA
  })).finish())

  const stickerField = readWireFields(
    readWireFields(readWireFields(encoded)[0].bytes)[0].bytes
  )[0]

  const sticker = WAProto.Message.StickerMessage.decode(stickerField.bytes)
  assert.equal(sticker.url, STICKER_MEDIA.url)
  assert.equal(sticker.width, 512)
  assert.equal(sticker.isAnimated, true)
})

test('quoted replies attach contextInfo to the sticker, not the wrapper', () => {
  const quoted = {
    key: { id: 'ABC123', remoteJid: '123@g.us', fromMe: false },
    participant: '555@s.whatsapp.net',
    message: { conversation: 'look at this' }
  }

  const contextInfo = quotedContextInfo('123@g.us', quoted, '999@s.whatsapp.net')

  assert.equal(contextInfo.stanzaId, 'ABC123')
  assert.equal(contextInfo.participant, '555@s.whatsapp.net')
  assert.equal(contextInfo.quotedMessage.conversation, 'look at this')
  assert.equal(contextInfo.remoteJid, undefined)
  assert.equal(quotedContextInfo('123@g.us', null, '999@s.whatsapp.net'), null)
})

test('sessions are keyed per chat and sender and expire on the TTL', () => {
  const originalNow = Date.now
  let now = 1_000
  Date.now = () => now

  try {
    clearSoundStickerSession('a@g.us', '1@s.whatsapp.net')
    clearSoundStickerSession('a@g.us', '2@s.whatsapp.net')

    setSoundStickerSession('a@g.us', '1@s.whatsapp.net', { awaiting: 'audio' })
    assert.equal(peekSoundStickerSession('a@g.us', '1@s.whatsapp.net').awaiting, 'audio')

    /* a different sender in the same chat must not see it */
    assert.equal(peekSoundStickerSession('a@g.us', '2@s.whatsapp.net'), null)

    now += SOUND_STICKER_TTL_MS + 1
    assert.equal(peekSoundStickerSession('a@g.us', '1@s.whatsapp.net'), null)
  } finally {
    Date.now = originalNow
    clearSoundStickerSession('a@g.us', '1@s.whatsapp.net')
  }
})

test('the follow-up hook ignores commands and mismatched media', async () => {
  const runtime = { safeSendMessage: async () => {}, reactTo: async () => {} }
  const base = {
    runtime,
    chatId: 'hook@g.us',
    userId: '7@s.whatsapp.net',
    prefix: '*'
  }

  assert.equal(soundStickerSessionCount(), 0)
  assert.equal(await handleSoundStickerFollowUp({
    ...base,
    message: { message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus' } } }
  }), false)

  setSoundStickerSession(base.chatId, base.userId, { awaiting: 'audio', sticker: null })

  /* a command must never be swallowed by the hook */
  assert.equal(await handleSoundStickerFollowUp({
    ...base,
    text: '*ss hello',
    message: { message: { audioMessage: {} } }
  }), false)

  /* the wrong half of the pair is ignored too */
  assert.equal(await handleSoundStickerFollowUp({
    ...base,
    message: { message: { imageMessage: {} } }
  }), false)

  clearSoundStickerSession(base.chatId, base.userId)
})


function fakeRuntime(capture) {
  return {
    sock: {
      user: { id: '999:1@s.whatsapp.net' },
      waUploadToServer: async (filePath, options) => ({
        mediaUrl: `https://mmg.test/${options.mediaType}`,
        directPath: `/mms/${options.mediaType}/abc`
      }),
      relayMessage: async (jid, message, options) => {
        capture.push({ jid, message, options })
      }
    },
    safeSendMessage: async () => {},
    reactTo: async () => {}
  }
}

/* Runs a callback with X_SS_TYPE_ATTR set, restoring the previous value. */
async function withTypeAttr(value, run) {
  const previous = process.env.X_SS_TYPE_ATTR

  if (value === undefined) delete process.env.X_SS_TYPE_ATTR
  else process.env.X_SS_TYPE_ATTR = value

  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.X_SS_TYPE_ATTR
    else process.env.X_SS_TYPE_ATTR = previous
  }
}

test('sendSoundSticker relays one media stanza carrying both parts', async () => {
  const captured = []
  const runtime = fakeRuntime(captured)

  await withTypeAttr('media', () => sendSoundSticker(runtime, '123@g.us', {
    sticker: Buffer.from('sticker-bytes'),
    audio: Buffer.from('audio-bytes'),
    isAnimated: false,
    audioSeconds: 4
  }))

  assert.equal(captured.length, 1)

  const [sent] = captured
  assert.equal(sent.jid, '123@g.us')
  assert.deepEqual(sent.options.additionalAttributes, {
    type: 'media',
    mediatype: 'sticker'
  })
  assert.ok(sent.options.messageId)

  const sound = sent.message.soundStickerMessage
  assert.ok(sound, 'the relayed message must use field 134')
  assert.ok(sound.message.stickerMessage, 'the wrapper must hold a sticker')
  assert.equal(
    sound.message.stickerMessage.audioMessage.mimetype,
    'audio/ogg; codecs=opus'
  )
  assert.equal(sound.message.stickerMessage.audioMessage.seconds, 4)
  assert.equal(sound.message.stickerMessage.audioMessage.ptt, false)

  /* and it really encodes to the undocumented field */
  const encoded = Buffer.from(WAProto.Message.encode(sent.message).finish())
  assert.deepEqual(fieldNames(readWireFields(encoded)), ['134:2'])
})

test('X_SS_TYPE_ATTR selects the stanza type hint, defaulting to none', async () => {
  /* default: no hint at all */
  assert.deepEqual(await withTypeAttr(undefined, async () => resolveSoundStickerTypeAttrs()), {
    mode: 'off',
    attrs: null
  })

  assert.deepEqual(await withTypeAttr('', async () => resolveSoundStickerTypeAttrs()), {
    mode: 'off',
    attrs: null
  })

  assert.deepEqual(await withTypeAttr('off', async () => resolveSoundStickerTypeAttrs()), {
    mode: 'off',
    attrs: null
  })

  assert.deepEqual(await withTypeAttr('text', async () => resolveSoundStickerTypeAttrs()), {
    mode: 'text',
    attrs: { type: 'text' }
  })

  assert.deepEqual(await withTypeAttr('media', async () => resolveSoundStickerTypeAttrs()), {
    mode: 'media',
    attrs: { type: 'media', mediatype: 'sticker' }
  })

  /* case and padding are tolerated */
  assert.equal((await withTypeAttr('  MEDIA ', async () => resolveSoundStickerTypeAttrs())).mode, 'media')

  /* typos fall back to off instead of sending something unintended */
  assert.equal((await withTypeAttr('sticker', async () => resolveSoundStickerTypeAttrs())).mode, 'off')

  /* inherited Object keys must not be treated as modes */
  assert.equal((await withTypeAttr('constructor', async () => resolveSoundStickerTypeAttrs())).mode, 'off')
  assert.equal((await withTypeAttr('__proto__', async () => resolveSoundStickerTypeAttrs())).mode, 'off')
})

test('the default envelope carries no additionalAttributes', async () => {
  const captured = []

  await withTypeAttr(undefined, () => sendSoundSticker(fakeRuntime(captured), '123@g.us', {
    sticker: Buffer.from('sticker-bytes'),
    audio: Buffer.from('audio-bytes'),
    audioSeconds: 3
  }))

  assert.equal(Object.hasOwn(captured[0].options, 'additionalAttributes'), false)
})

test('sendSoundSticker refuses payloads that cannot fit in one sticker', async () => {
  const runtime = fakeRuntime([])

/* ---- hybrid payload (X_SS_HYBRID=1) ------------------------------------- */

async function withHybrid(value, run) {
  const previous = process.env.X_SS_HYBRID

  if (value === undefined) delete process.env.X_SS_HYBRID
  else process.env.X_SS_HYBRID = value

  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.X_SS_HYBRID
    else process.env.X_SS_HYBRID = previous
  }
}

test('X_SS_HYBRID accepts the usual truthy spellings only', async () => {
  for (const value of ['1', 'true', 'TRUE', ' on ', 'yes']) {
    assert.equal(await withHybrid(value, async () => soundStickerHybridEnabled()), true, value)
  }

  for (const value of [undefined, '', '0', 'false', 'off', 'no', 'hybrid']) {
    assert.equal(await withHybrid(value, async () => soundStickerHybridEnabled()), false, String(value))
  }
})

test('the hybrid payload adds a silent sticker next to field 134', () => {
  installSoundStickerCodec()

  const content = buildSoundStickerContent({
    stickerMessage: STICKER_MEDIA,
    audioMessage: AUDIO_MEDIA,
    hybrid: true
  })

  assert.ok(content.stickerMessage, 'a top-level sticker must be present')
  assert.equal(Object.hasOwn(content.stickerMessage, 'audioMessage'), false,
    'the top-level sticker must stay silent')
  assert.equal(content.stickerMessage.url, STICKER_MEDIA.url)

  const inside = content.soundStickerMessage.message.stickerMessage
  assert.equal(inside.audioMessage.mimetype, 'audio/ogg; codecs=opus')

  /* this is the point of the hybrid: Baileys' getMediaType() reads the
   * normalized content, so it reports "sticker" again and the <enc> node gets
   * mediatype=sticker */
  const normalized = normalizeMessageContent(content)
  assert.ok(normalized.stickerMessage, 'getMediaType() will report sticker')

  const encoded = Buffer.from(WAProto.Message.encode(content).finish())
  assert.deepEqual(fieldNames(readWireFields(encoded)), ['26:2', '134:2'])

  const stickerOnly = readWireFields(encoded)[0]
  const topSticker = WAProto.Message.StickerMessage.decode(stickerOnly.bytes)
  assert.equal(topSticker.url, STICKER_MEDIA.url)
})

test('the default payload stays field 134 only', () => {
  const content = buildSoundStickerContent({
    stickerMessage: STICKER_MEDIA,
    audioMessage: AUDIO_MEDIA
  })

  assert.equal(Object.hasOwn(content, 'stickerMessage'), false)
  assert.ok(normalizeMessageContent(content).stickerMessage === undefined)
})

test('sendSoundSticker honours X_SS_HYBRID', async () => {
  const captured = []

  await withHybrid('1', () => sendSoundSticker(fakeRuntime(captured), '123@g.us', {
    sticker: Buffer.from('sticker-bytes'),
    audio: Buffer.from('audio-bytes'),
    audioSeconds: 3
  }))

  const [sent] = captured
  assert.ok(sent.message.stickerMessage, 'hybrid sends a top-level sticker')
  assert.ok(sent.message.soundStickerMessage, 'and keeps field 134')

  const encoded = Buffer.from(WAProto.Message.encode(sent.message).finish())
  assert.deepEqual(fieldNames(readWireFields(encoded)), ['26:2', '134:2'])

  const plain = []
  await withHybrid(undefined, () => sendSoundSticker(fakeRuntime(plain), '123@g.us', {
    sticker: Buffer.from('sticker-bytes'),
    audio: Buffer.from('audio-bytes'),
    audioSeconds: 3
  }))

  assert.equal(Object.hasOwn(plain[0].message, 'stickerMessage'), false)
})


  await assert.rejects(
    () => sendSoundSticker(runtime, '123@g.us', {
      sticker: Buffer.alloc(600 * 1024),
      audio: Buffer.alloc(500 * 1024)
    }),
    (error) => error.code === 'TOO_LARGE'
  )
})

/* ---- ffmpeg-backed checks (skipped when the binary is absent) ------------ */

function hasFfmpeg() {
  return new Promise((resolve) => {
    const child = spawn(
      process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg',
      ['-version'],
      { stdio: 'ignore' }
    )

    child.on('error', () => resolve(false))
    child.on('close', (code) => resolve(code === 0))
  })
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg',
      args,
      { stdio: ['ignore', 'ignore', 'pipe'] }
    )

    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (code) => (
      code === 0 ? resolve() : reject(new Error(stderr.slice(-400)))
    ))
    child.on('error', reject)
  })
}

test('audio is normalised to mono 48 kHz Opus and trimmed to the ceiling', async (t) => {
  if (!(await hasFfmpeg())) return t.skip('ffmpeg is not installed')

  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xbot-sound-test-'))

  try {
    const source = path.join(dir, 'tone.wav')
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=25',
      '-ac', '2', '-ar', '44100', '-y', source
    ])

    const track = await toSoundTrack(await fsp.readFile(source))

    assert.equal(track.seconds, 10, 'clips are trimmed to the 10 second ceiling')
    assert.equal(track.mimetype, 'audio/ogg; codecs=opus')
    assert.equal(track.buffer.subarray(0, 4).toString('ascii'), 'OggS')
    assert.ok(track.buffer.length > 4000, 'the track must contain real audio')
    assert.ok(track.buffer.length < 900 * 1024)

    const short = await toSoundTrack(await fsp.readFile(source), { maxSeconds: 5 })
    assert.equal(short.seconds, 5)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('the sound is pulled out of a video as well', async (t) => {
  if (!(await hasFfmpeg())) return t.skip('ffmpeg is not installed')

  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xbot-sound-test-'))

  try {
    const clip = path.join(dir, 'clip.mp4')
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'sine=frequency=330:duration=6',
      '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=6',
      '-shortest', '-c:v', 'libx264', '-c:a', 'aac', '-pix_fmt', 'yuv420p',
      '-y', clip
    ])

    const track = await toSoundTrack(await fsp.readFile(clip), {
      maxSeconds: VIDEO_AUDIO_MAX_SECONDS
    })

    assert.equal(track.seconds, VIDEO_AUDIO_MAX_SECONDS)
    assert.ok(track.buffer.length > 4000, 'MP4 audio must survive the seekable-input path')
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('the generated cover is a WebP with exactly one pack EXIF chunk', async (t) => {
  if (!(await hasFfmpeg())) return t.skip('ffmpeg is not installed')

  const cover = await buildDefaultCover({ seconds: 6 })

  assert.equal(cover.buffer.subarray(0, 4).toString('ascii'), 'RIFF')
  assert.equal(cover.buffer.subarray(8, 12).toString('ascii'), 'WEBP')
  assert.ok(cover.buffer.includes(Buffer.from('EXIF', 'ascii')))
  assert.equal(cover.isAnimated, false)
  assert.ok(cover.buffer.length < 500 * 1024)

  /* re-stickering an existing sticker must not stack EXIF chunks */
  const again = await prepareSoundStickerVisual(cover.buffer, { animated: false })
  const exifChunks = again.buffer.toString('latin1').split('EXIF').length - 1
  assert.equal(exifChunks, 1)
})

