/* -------------------------------------------------------------------------- */
/* Sound sticker service — WhatsApp "audio stickers" (sticker + sound)         */
/* -------------------------------------------------------------------------- */

/* WhatsApp sound stickers are NOT a documented message type. On the wire they
 * ride in a top-level Message field that the published proto does not know yet:
 *
 *   Message.134                      // FutureProofMessage-shaped wrapper
 *     └─ 1: Message                  //   a full Message
 *          └─ 26: StickerMessage     //   the usual sticker fields 1..22
 *               ├─ 24: varint         //   sound flag (0 is what clients send)
 *               └─ 26: AudioMessage   //   the sound, Ogg/Opus mono 48 kHz
 *
 * Baileys 7.0.0-rc14 generated protos stop at field 114, so both `decode` and
 * `encode` silently drop the wrapper (see WhiskeySockets/Baileys#2932).
 *
 * Instead of editing node_modules or hand-splicing wire bytes into the stanza
 * we teach the already-loaded generated classes about the two extra fields by
 * wrapping their static `encode` functions. Generated code resolves
 * `$root.proto.Message.encode` at call time, so the wrapper is honoured
 * everywhere — including inside the `deviceSentMessage` copy Baileys fans out
 * to our own devices. Nothing changes for messages that do not carry the extra
 * fields, and nothing is patched on the decode path, so inbound traffic keeps
 * decoding exactly as it does today.
 */

import { spawn } from 'node:child_process'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'

import {
  WAProto,
  downloadMediaMessage,
  generateMessageIDV2,
  normalizeMessageContent,
  prepareWAMessageMedia
} from '@whiskeysockets/baileys'

import {
  StickerError,
  addWebpExif,
  prepareFfmpegInput,
  runFfmpegArgs,
  toSticker
} from './sticker-service.mjs'

/* Message.soundStickerMessage and StickerMessage.audioMessage tags. */
const TAG_SOUND_STICKER = (134 << 3) | 2
const TAG_STICKER_MESSAGE = (26 << 3) | 2

const CODEC_FLAG = Symbol.for('xbot.soundStickerCodec')
const SOUND_STICKER_KEY = 'soundStickerMessage'
const AUDIO_FIELD_KEY = 'audioMessage'

const AUDIO_MIMETYPE = 'audio/ogg; codecs=opus'
/* WhatsApp caps sound stickers at 10 s; clips taken from video are capped at
 * 5 s, which is what the official clients do. */
const AUDIO_MAX_SECONDS = 10
const VIDEO_AUDIO_MAX_SECONDS = 5
const AUDIO_MAX_BYTES = 900 * 1024
const AUDIO_SAMPLE_RATE = 48000

/* Both files together must stay under 1 MB. */
const SOUND_STICKER_MAX_BYTES = 1000 * 1024

class SoundStickerError extends StickerError {
  constructor(code, message) {
    super(code, message)
    this.name = 'SoundStickerError'
  }
}

/* ---- protobuf wire helpers ---------------------------------------------- */

/* Used by the tests to read the wire shape back out of an encode. */
function readVarint(buffer, start) {
  let value = 0
  let shift = 0
  let index = start

  while (index < buffer.length) {
    const byte = buffer[index]
    index += 1
    value += (byte & 0x7f) * (2 ** shift)
    if (!(byte & 0x80)) break
    shift += 7
  }

  return { value, index }
}

/* One-level protobuf walk: [{ field, wire, bytes | value }]. Enough to assert
 * that field 134 → 1 → 26 → 26 is really on the wire. */
function readWireFields(buffer) {
  const out = []
  let index = 0

  while (index < buffer.length) {
    const tag = readVarint(buffer, index)
    index = tag.index
    const field = Math.floor(tag.value / 8)
    const wire = tag.value % 8

    if (wire === 0) {
      const value = readVarint(buffer, index)
      index = value.index
      out.push({ field, wire, value: value.value })
    } else if (wire === 2) {
      const length = readVarint(buffer, index)
      index = length.index
      out.push({ field, wire, bytes: buffer.subarray(index, index + length.value) })
      index += length.value
    } else {
      out.push({ field, wire, unsupported: true })
      break
    }
  }

  return out
}

/* ---- proto codec patch --------------------------------------------------- */

function patchStaticEncode(Type, build) {
  if (!Type || typeof Type.encode !== 'function' || Type.encode[CODEC_FLAG]) return

  const original = Type.encode

  /* Generated encoders answer with a protobufjs Writer (Baileys itself calls
   * `.finish()` on it in encodeWAMessage), so the wrappers have to keep that
   * contract instead of returning raw bytes. */
  const patched = function encode(message, writer) {
    const extra = build(message, writer, original)
    return extra === undefined ? original.call(Type, message, writer) : extra
  }

  patched[CODEC_FLAG] = true
  Type.encode = patched
}

let codecInstalled = false

/* If a future Baileys starts encoding these fields itself, appending them again
 * would duplicate the field on the wire. Probe the untouched encoder first and
 * leave the build alone when it already knows about them. */
function alreadyEncodes(type, probe, fieldNumber) {
  try {
    const bytes = Buffer.from(type.encode(probe).finish())
    return readWireFields(bytes).some((field) => field.field === fieldNumber)
  } catch {
    return false
  }
}

/* Idempotent: safe to call from every entry point. */
function installSoundStickerCodec() {
  if (codecInstalled) return

  const Message = WAProto?.Message
  const StickerMessage = Message?.StickerMessage

  if (!Message || !StickerMessage || typeof Message.encode !== 'function') {
    throw new SoundStickerError(
      'UNSUPPORTED',
      'This Baileys build does not expose the message protos needed for sound stickers'
    )
  }

  /* StickerMessage: append the embedded AudioMessage as field 26. */
  if (!alreadyEncodes(
    StickerMessage,
    { url: 'probe', [AUDIO_FIELD_KEY]: { url: 'probe' } },
    26
  )) {
    patchStaticEncode(StickerMessage, (message, writer, original) => {
      const audio = message?.[AUDIO_FIELD_KEY]
      if (!audio) return undefined

      const rest = { ...message }
      delete rest[AUDIO_FIELD_KEY]

      const audioBytes = Buffer.from(WAProto.Message.AudioMessage.encode(audio).finish())

      /* `original` hands back the writer we passed in — or a fresh one when the
       * caller wants finished bytes — so both paths append to the same place. */
      const out = original.call(StickerMessage, rest, writer)
      out.uint32(TAG_STICKER_MESSAGE).bytes(audioBytes)
      return out
    })
  }

  /* Message: wrap the whole sticker in the FutureProof-shaped field 134. */
  if (!alreadyEncodes(
    Message,
    { [SOUND_STICKER_KEY]: { message: { conversation: 'probe' } } },
    134
  )) {
    patchStaticEncode(Message, (message, writer, original) => {
      const soundSticker = message?.[SOUND_STICKER_KEY]
      if (!soundSticker) return undefined

      const rest = { ...message }
      delete rest[SOUND_STICKER_KEY]

      const wrapperBytes = Buffer.from(
        Message.FutureProofMessage.encode(soundSticker).finish()
      )

      const out = original.call(Message, rest, writer)
      out.uint32(TAG_SOUND_STICKER).bytes(wrapperBytes)
      return out
    })
  }

  codecInstalled = true
}

/* ---- message building ---------------------------------------------------- */

function contentKeyOf(content) {
  if (!content) return undefined
  return Object.keys(content).find(
    key => (key === 'conversation' || key.includes('Message')) &&
      key !== 'senderKeyDistributionMessage'
  )
}

/* Mirrors what Baileys does for regular replies: the quote lives inside the
 * sticker's contextInfo, because the sound-sticker wrapper itself has no
 * contextInfo field that clients read. */
function quotedContextInfo(jid, quoted, userJid) {
  if (!quoted?.key?.id) return null

  const normalized = normalizeMessageContent(quoted.message) || quoted.message
  const type = contentKeyOf(normalized)
  if (!type) return null

  const participant = quoted.key.fromMe
    ? userJid
    : quoted.participant || quoted.key.participant || quoted.key.remoteJid

  const quotedValue = normalized[type]
  const quotedMessage = {
    [type]: typeof quotedValue === 'object' && quotedValue !== null
      ? { ...quotedValue, contextInfo: undefined }
      : quotedValue
  }

  const contextInfo = {
    stanzaId: quoted.key.id,
    participant,
    quotedMessage
  }

  if (jid !== quoted.key.remoteJid) {
    contextInfo.remoteJid = quoted.key.remoteJid
  }

  return contextInfo
}

/* Exported so tests can assert the exact wire shape without uploading.
 *
 * `hybrid` also drops a silent copy of the sticker at the top level. Baileys
 * derives the <enc> node's mediatype from the message content and cannot see
 * inside field 134, so the extra copy makes getMediaType() answer "sticker"
 * again — and recipients whose client does not understand sound stickers yet
 * still get a normal sticker instead of nothing at all. The audio never goes
 * into that copy; it stays inside the field 134 wrapper. */
function buildSoundStickerContent({ stickerMessage, audioMessage, hybrid = false }) {
  const content = {
    [SOUND_STICKER_KEY]: {
      message: {
        stickerMessage: {
          ...stickerMessage,
          [AUDIO_FIELD_KEY]: audioMessage
        }
      }
    }
  }

  if (hybrid) {
    content.stickerMessage = { ...stickerMessage }
  }

  return content
}

/* ---- audio track --------------------------------------------------------- */

/* Each rung trades bitrate, then length, for size. `-vn -sn -dn -map 0:a:0` is
 * what stops the MP3-with-album-art trap: without it ffmpeg copies the cover
 * artwork as a video stream into the .ogg and clients play nothing. */
const AUDIO_LADDER = [
  { seconds: 10, bitrate: '64k' },
  { seconds: 10, bitrate: '48k' },
  { seconds: 10, bitrate: '32k' },
  { seconds: 8, bitrate: '24k' },
  { seconds: 6, bitrate: '24k' },
  { seconds: 5, bitrate: '16k' }
]

function buildAudioArgs(attempt, maxSeconds, inputArg, outputPath) {
  const step = AUDIO_LADDER[Math.min(attempt, AUDIO_LADDER.length - 1)]
  const seconds = Math.min(maxSeconds, step.seconds)

  return [
    '-i', inputArg,
    '-vn', '-sn', '-dn',
    '-map', '0:a:0',
    '-t', String(seconds),
    '-ac', '1',
    '-ar', String(AUDIO_SAMPLE_RATE),
    '-c:a', 'libopus',
    '-b:a', step.bitrate,
    '-f', 'ogg',
    '-y', outputPath
  ]
}

function ffprobePath() {
  return process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
}

function probeAudioSeconds(filePath) {
  return new Promise((resolve) => {
    let child

    try {
      child = spawn(
        ffprobePath(),
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', filePath],
        { stdio: ['ignore', 'pipe', 'ignore'] }
      )
    } catch {
      resolve(null)
      return
    }

    let out = ''

    child.stdout.on('data', (chunk) => {
      out += chunk.toString()
    })
    child.on('error', () => resolve(null))
    child.on('close', (code) => {
      const value = Number.parseFloat(out.trim())
      resolve(code === 0 && Number.isFinite(value) && value > 0 ? value : null)
    })
  })
}

/* Converts any audio (or the audio track of a video) into the Ogg/Opus mono
 * 48 kHz track a sound sticker needs. Returns the buffer plus the real
 * duration, so the AudioMessage can be built without Baileys re-probing it. */
async function toSoundTrack(inputBuffer, { maxSeconds = AUDIO_MAX_SECONDS } = {}) {
  if (!inputBuffer || !Buffer.isBuffer(inputBuffer) || !inputBuffer.length) {
    throw new SoundStickerError('UNSUPPORTED', 'No audio to work with')
  }

  const budget = Math.max(1, Math.min(maxSeconds, AUDIO_MAX_SECONDS))
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xbot-sound-'))
  const outputPath = path.join(tempDir, 'sound.ogg')
  let lastError = null

  try {
    const { inputArg, stdin } = await prepareFfmpegInput(inputBuffer, tempDir)

    for (let attempt = 0; attempt < AUDIO_LADDER.length; attempt += 1) {
      try {
        const output = await runFfmpegArgs(
          buildAudioArgs(attempt, budget, inputArg, outputPath),
          stdin,
          undefined,
          outputPath
        )

        if (output.length > 0 && output.length <= AUDIO_MAX_BYTES) {
          const probed = await probeAudioSeconds(outputPath)
          const seconds = probed
            ? Math.min(budget, Math.max(1, Math.round(probed)))
            : Math.min(budget, AUDIO_LADDER[attempt].seconds)

          return { buffer: output, seconds, mimetype: AUDIO_MIMETYPE }
        }

        lastError = new SoundStickerError(
          'TOO_LARGE',
          'That sound is too long or too heavy for a sound sticker'
        )
      } catch (error) {
        if (error?.code === 'FFMPEG_MISSING') throw error
        lastError = error
      }

      await fsp.rm(outputPath, { force: true }).catch(() => {})
    }

    if (lastError && lastError.code !== 'TOO_LARGE') throw lastError
    throw new SoundStickerError(
      'TOO_LARGE',
      'That sound is too long or too heavy for a sound sticker'
    )
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

/* ---- sticker visual ------------------------------------------------------ */

function isWebp(buffer) {
  return Boolean(
    buffer &&
    buffer.length > 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  )
}

/* Every visual path ends here: one 512px WebP with our pack EXIF and no
 * `sound-sha256` entry — the two production bots that ship working sound
 * stickers agree that extra EXIF key is what breaks playback on iOS. */
async function prepareSoundStickerVisual(inputBuffer, { animated = false } = {}) {
  if (!inputBuffer || !Buffer.isBuffer(inputBuffer) || !inputBuffer.length) {
    throw new SoundStickerError('UNSUPPORTED', 'No image to work with')
  }

  /* A sticker the user already sent keeps its exact pixels whenever it fits. */
  const webpBuffer = isWebp(inputBuffer) && inputBuffer.length <= 500 * 1024
    ? inputBuffer
    : await toSticker(inputBuffer, { animated })

  return {
    buffer: addWebpExif(webpBuffer, 'Velvet Devil', 'X-Bot'),
    isAnimated: Boolean(animated)
  }
}

/* Square cover for the audio-only mode: a crimson pulse over the Velvet Devil
 * gradient. Drawn as SVG shapes (no emoji font dependency) and pushed through
 * the same ffmpeg path as every other sticker. */
function coverSvg({ seconds = 0 } = {}) {
  const bars = []

  for (let index = 0; index < 17; index += 1) {
    const height = 26 + Math.round(
      70 * Math.abs(Math.sin((index + 1) * 1.37 + seconds * 0.7))
    )

    bars.push(
      `<rect x="${96 + index * 19}" y="${Math.round(256 - height / 2)}" width="9" height="${height}" rx="4.5" fill="url(#wave)"/>`
    )
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#090709"/><stop offset="1" stop-color="#3d0d1b"/></linearGradient>
    <linearGradient id="wave" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#f7b3c1"/><stop offset="1" stop-color="#be123c"/></linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <circle cx="256" cy="256" r="196" fill="none" stroke="#6b2635" stroke-width="2"/>
  <circle cx="256" cy="256" r="150" fill="none" stroke="#6b2635" stroke-width="1" opacity="0.7"/>
  ${bars.join('')}
  <circle cx="256" cy="378" r="9" fill="#be123c"/>
  <text x="256" y="424" text-anchor="middle" fill="#f3e5c7" font-family="Arial,sans-serif" font-size="25" font-weight="700" letter-spacing="6">SOUND STICKER</text>
  <text x="256" y="456" text-anchor="middle" fill="#bd9149" font-family="Arial,sans-serif" font-size="15" letter-spacing="5">VELVET DEVIL</text>
</svg>`
}

async function buildDefaultCover({ seconds = 0 } = {}) {
  const png = await sharp(Buffer.from(coverSvg({ seconds }))).png().toBuffer()
  return prepareSoundStickerVisual(png, { animated: false })
}

/* ---- sending ------------------------------------------------------------- */

/* WhatsApp validates the stanza after the payload is encrypted, and the type
 * hint on the outer <message> node is the one piece of that envelope we
 * control. `X_SS_TYPE_ATTR` lets both candidates be compared on a live account
 * without editing or redeploying:
 *
 *   off    (default) send no hint at all — closest to the reference senders
 *   text   declare the stanza as text
 *   media  declare it as media with mediatype=sticker
 *
 * The <enc> node attrs are derived inside Baileys from the message content, so
 * they stay the same whichever mode is picked. */
const SOUND_STICKER_TYPE_ATTRS = {
  off: null,
  text: { type: 'text' },
  media: { type: 'media', mediatype: 'sticker' }
}

let loggedTypeAttrMode = null
let loggedHybridPayload = null

/* `X_SS_HYBRID=1` adds the silent top-level sticker next to field 134. Off by
 * default — it is the experiment for the smax-invalid (479) rejection. */
const HYBRID_TRUTHY = new Set(['1', 'true', 'on', 'yes'])

function soundStickerHybridEnabled() {
  return HYBRID_TRUTHY.has(String(process.env.X_SS_HYBRID ?? '').trim().toLowerCase())
}

function resolveSoundStickerTypeAttrs() {
  const raw = String(process.env.X_SS_TYPE_ATTR ?? '').trim().toLowerCase()

  if (!raw) return { mode: 'off', attrs: null }

  if (!Object.hasOwn(SOUND_STICKER_TYPE_ATTRS, raw)) {
    console.warn(
      `[X SOUND STICKER] unknown X_SS_TYPE_ATTR="${raw}" — expected off, text or media. Using off.`
    )
    return { mode: 'off', attrs: null }
  }

  return { mode: raw, attrs: SOUND_STICKER_TYPE_ATTRS[raw] }
}

/* Uploads both parts, then relays one message whose wire form is
 * Message.134 → Message → StickerMessage(+AudioMessage). */
async function sendSoundSticker(runtime, jid, {
  sticker,
  audio,
  isAnimated = false,
  audioSeconds = 0,
  quoted = null
}) {
  const sock = runtime?.sock

  if (!sock?.relayMessage || !sock?.waUploadToServer) {
    throw new SoundStickerError('UNSUPPORTED', 'WhatsApp is not connected')
  }

  installSoundStickerCodec()

  if (sticker.length + audio.length > SOUND_STICKER_MAX_BYTES) {
    throw new SoundStickerError(
      'TOO_LARGE',
      'The sticker and its sound are too large together'
    )
  }

  const [stickerMedia, audioMedia] = await Promise.all([
    prepareWAMessageMedia({ sticker }, { upload: sock.waUploadToServer }),
    prepareWAMessageMedia(
      {
        audio,
        mimetype: AUDIO_MIMETYPE,
        ptt: false,
        ...(audioSeconds ? { seconds: audioSeconds } : {})
      },
      { upload: sock.waUploadToServer }
    )
  ])

  const stickerMessage = {
    ...stickerMedia.stickerMessage,
    isAnimated: Boolean(isAnimated)
  }

  const contextInfo = quotedContextInfo(jid, quoted, sock.user?.id)
  if (contextInfo) stickerMessage.contextInfo = contextInfo

  const hybrid = soundStickerHybridEnabled()

  const content = buildSoundStickerContent({
    stickerMessage,
    audioMessage: audioMedia.audioMessage,
    hybrid
  })

  const messageId = generateMessageIDV2(sock.user?.id || '')
  const { mode: typeAttrMode, attrs: typeAttrs } = resolveSoundStickerTypeAttrs()

  if (loggedTypeAttrMode !== typeAttrMode) {
    loggedTypeAttrMode = typeAttrMode
    console.log(`[X SOUND STICKER] stanza type attr: ${typeAttrMode}`)
  }

  if (loggedHybridPayload !== hybrid) {
    loggedHybridPayload = hybrid
    console.log(
      `[X SOUND STICKER] payload: ${hybrid ? 'hybrid (silent sticker + field 134)' : 'field 134 only'}`
    )
  }

  await runtime.throttleSend(jid)

  await sock.relayMessage(jid, content, {
    messageId,
    ...(typeAttrs ? { additionalAttributes: typeAttrs } : {})
  })

  return { key: { remoteJid: jid, fromMe: true, id: messageId }, messageId }
}

/* ---- two-step sessions --------------------------------------------------- */

/* A sound sticker needs two media items, but WhatsApp only lets you reply to
 * one thing at a time, so the follow-up half is held here: keyed per
 * chat + sender, expired after two minutes, one live session per person. */
const SOUND_STICKER_TTL_MS = 2 * 60 * 1000
const SESSION_SWEEP_MS = 30 * 1000

const sessions = new Map()
let sweepTimer = null

function sessionKey(chatId, userId) {
  return `${chatId}::${userId}`
}

function sweepSessions() {
  const now = Date.now()

  for (const [key, session] of sessions) {
    if (now - session.updatedAt > SOUND_STICKER_TTL_MS) sessions.delete(key)
  }

  if (!sessions.size && sweepTimer) {
    clearInterval(sweepTimer)
    sweepTimer = null
  }
}

function scheduleSweep() {
  if (sweepTimer) return
  sweepTimer = setInterval(sweepSessions, SESSION_SWEEP_MS)
  sweepTimer.unref?.()
}

function setSoundStickerSession(chatId, userId, patch = {}) {
  if (!chatId || !userId) return null

  const session = {
    ...(sessions.get(sessionKey(chatId, userId)) || {}),
    ...patch,
    chatId,
    userId,
    updatedAt: Date.now()
  }

  sessions.set(sessionKey(chatId, userId), session)
  scheduleSweep()
  return session
}

function peekSoundStickerSession(chatId, userId) {
  if (!chatId || !userId) return null

  const key = sessionKey(chatId, userId)
  const session = sessions.get(key)
  if (!session) return null

  if (Date.now() - session.updatedAt > SOUND_STICKER_TTL_MS) {
    sessions.delete(key)
    return null
  }

  return session
}

function clearSoundStickerSession(chatId, userId) {
  if (!chatId || !userId) return false
  return sessions.delete(sessionKey(chatId, userId))
}

function soundStickerSessionCount() {
  return sessions.size
}

/* ---- follow-up hook ------------------------------------------------------ */

const AUDIO_KEYS = ['audioMessage']
const VISUAL_KEYS = ['imageMessage', 'videoMessage', 'stickerMessage']

function pickMedia(content) {
  const audioKey = AUDIO_KEYS.find(key => content?.[key])
  if (audioKey) return { kind: 'audio', key: audioKey }

  const visualKey = VISUAL_KEYS.find(key => content?.[key])
  if (visualKey) return { kind: 'visual', key: visualKey }

  return null
}

/* Called for every inbound message before command parsing. Exits immediately
 * when nobody is mid-flow, and never steals a message that starts with the
 * command prefix — that one belongs to `.ss` itself. */
async function handleSoundStickerFollowUp({
  runtime,
  chatId,
  userId,
  message,
  text = '',
  prefix = null
}) {
  if (!sessions.size) return false

  const session = peekSoundStickerSession(chatId, userId)
  if (!session) return false
  if (prefix && text && text.startsWith(prefix)) return false

  const content = normalizeMessageContent(message?.message) || message?.message || {}
  const media = pickMedia(content)
  if (!media) return false
  if (session.awaiting === 'audio' && media.kind !== 'audio') return false
  if (session.awaiting === 'visual' && media.kind !== 'visual') return false

  clearSoundStickerSession(chatId, userId)

  try {
    const buffer = await downloadMediaMessage(message, 'buffer', {})
    const wantsAudio = session.awaiting === 'audio'

    const visual = wantsAudio
      ? session.sticker
      : await prepareSoundStickerVisual(buffer, {
        animated:
          media.key === 'videoMessage' ||
          content?.[media.key]?.isAnimated === true
      })

    const track = wantsAudio
      ? await toSoundTrack(buffer, { maxSeconds: AUDIO_MAX_SECONDS })
      : session.track

    if (!visual?.buffer || !track?.buffer) {
      throw new SoundStickerError('UNSUPPORTED', 'That half of the sticker did not survive')
    }

    await sendSoundSticker(runtime, chatId, {
      sticker: visual.buffer,
      audio: track.buffer,
      isAnimated: visual.isAnimated,
      audioSeconds: track.seconds
    })

    try {
      if (message?.key) await runtime.reactTo?.(chatId, message.key, '🎵')
    } catch {}

    return true
  } catch (error) {
    console.warn('[X SOUND STICKER] follow-up failed:', error?.message || error)

    try {
      await runtime.safeSendMessage?.(
        chatId,
        { text: `❌ ${error?.message || 'Could not build that sound sticker.'}` },
        { label: 'sound sticker follow-up' }
      )
    } catch {}

    return true
  }
}

export {
  installSoundStickerCodec,
  buildSoundStickerContent,
  quotedContextInfo,
  readWireFields,
  toSoundTrack,
  prepareSoundStickerVisual,
  buildDefaultCover,
  sendSoundSticker,
  resolveSoundStickerTypeAttrs,
  soundStickerHybridEnabled,
  handleSoundStickerFollowUp,
  setSoundStickerSession,
  peekSoundStickerSession,
  clearSoundStickerSession,
  soundStickerSessionCount,
  SoundStickerError,
  AUDIO_MIMETYPE,
  AUDIO_MAX_SECONDS,
  VIDEO_AUDIO_MAX_SECONDS,
  SOUND_STICKER_MAX_BYTES,
  SOUND_STICKER_TTL_MS
}

