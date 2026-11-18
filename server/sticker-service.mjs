/* -------------------------------------------------------------------------- */
/* Sticker service — static & animated WEBP conversion via FFmpeg             */
/* -------------------------------------------------------------------------- */

import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { promises as fsp } from 'node:fs'

const MAX_DIM = 512
const MAX_SECONDS = 6
const TARGET_MAX_BYTES = 500 * 1024
const MAX_INPUT_BYTES = 15 * 1024 * 1024
const FFMPEG_TIMEOUT_MS = 60000

class StickerError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'StickerError'
    this.code = code
  }
}

function ffmpegPath() {
  return process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
}

function runFfmpegArgs(args, inputBuffer = null, timeoutMs = FFMPEG_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(ffmpegPath(), args, {
      stdio: inputBuffer ? ['pipe', 'pipe', 'pipe'] : 'pipe'
    })

    let stdout = []
    let stderr = []
    let timeoutId

    ffmpeg.stdout.on('data', (d) => stdout.push(d))
    ffmpeg.stderr.on('data', (d) => stderr.push(d))

    ffmpeg.on('close', (code) => {
      clearTimeout(timeoutId)
      if (code === 0) {
        resolve(Buffer.concat(stdout))
      } else {
        reject(new StickerError('CONVERSION_FAILED', Buffer.concat(stderr).toString().trim() || `ffmpeg exited with code ${code}`))
      }
    })

    ffmpeg.on('error', (err) => {
      clearTimeout(timeoutId)
      if (err.code === 'ENOENT') {
        reject(new StickerError('FFMPEG_MISSING', 'ffmpeg binary not found on PATH'))
      } else {
        reject(new StickerError('CONVERSION_FAILED', err.message))
      }
    })

    if (inputBuffer) {
      ffmpeg.stdin.write(inputBuffer)
      ffmpeg.stdin.end()
    }

    timeoutId = setTimeout(() => {
      ffmpeg.kill('SIGKILL')
      reject(new StickerError('CONVERSION_FAILED', 'ffmpeg timed out'))
    }, timeoutMs)
  })
}

function buildStaticArgs(inputBuffer) {
  return [
    '-i', 'pipe:0',
    '-vf', `scale=${MAX_DIM}:${MAX_DIM}:force_original_aspect_ratio=decrease,pad=${MAX_DIM}:${MAX_DIM}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=rgba`,
    '-c:v', 'libwebp', '-lossless', '0', '-q:v', '60',
    '-f', 'webp', '-y', 'pipe:1'
  ]
}

function buildAnimatedArgs(inputBuffer) {
  return [
    '-i', 'pipe:0',
    '-t', String(MAX_SECONDS),
    '-vf', `fps=15,scale=${MAX_DIM}:${MAX_DIM}:force_original_aspect_ratio=decrease,pad=${MAX_DIM}:${MAX_DIM}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
    '-loop', '0', '-an', '-fps_mode', 'passthrough', '-c:v', 'libwebp', '-lossless', '0', '-q:v', '60',
    '-f', 'webp', '-y', 'pipe:1'
  ]
}

function buildAnimatedLowQualityArgs(inputBuffer) {
  return [
    '-i', 'pipe:0',
    '-t', String(MAX_SECONDS),
    '-vf', `fps=10,scale=${MAX_DIM}:${MAX_DIM}:force_original_aspect_ratio=decrease,pad=${MAX_DIM}:${MAX_DIM}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
    '-loop', '0', '-an', '-fps_mode', 'passthrough', '-c:v', 'libwebp', '-lossless', '0', '-q:v', '50',
    '-f', 'webp', '-y', 'pipe:1'
  ]
}

async function toSticker(buffer, { animated = false } = {}) {
  if (!buffer || !Buffer.isBuffer(buffer)) {
    throw new StickerError('UNSUPPORTED', 'No input buffer provided')
  }

  if (buffer.length > MAX_INPUT_BYTES) {
    throw new StickerError('TOO_LARGE', `Source exceeds ${MAX_INPUT_BYTES / (1024 * 1024)}MB limit`)
  }

  let result
  let lastError

  // Primary attempt (in-memory piping)
  try {
    const args = animated ? buildAnimatedArgs(buffer) : buildStaticArgs(buffer)
    result = await runFfmpegArgs(args, buffer)
  } catch (err) {
    lastError = err
    if (err.code === 'FFMPEG_MISSING') throw err
  }

  // If animated result too large, retry with lower quality
  if (animated && result && result.length > TARGET_MAX_BYTES) {
    try {
      const lowArgs = buildAnimatedLowQualityArgs(buffer)
      const retryResult = await runFfmpegArgs(lowArgs, buffer)
      if (retryResult.length <= TARGET_MAX_BYTES) {
        result = retryResult
      } else if (retryResult.length < result.length) {
        result = retryResult
      }
    } catch (err) {
      // Keep the first result if retry fails
    }
  }

  if (!result) {
    throw lastError || new StickerError('CONVERSION_FAILED', 'ffmpeg produced no output')
  }

  if (result.length > TARGET_MAX_BYTES && animated) {
    throw new StickerError('TOO_LARGE', `Animated sticker exceeds ${TARGET_MAX_BYTES / 1024}KB limit`)
  }

  return result
}

export { StickerError, toSticker }