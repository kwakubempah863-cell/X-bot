/* -------------------------------------------------------------------------- */
/* Sticker service — static & animated WEBP conversion via FFmpeg             */
/* -------------------------------------------------------------------------- */

import { spawn } from 'node:child_process'

const MAX_DIM = 512
/* WhatsApp caps animated stickers at roughly 3 seconds; the fallback trims harder. */
const ANIMATED_SECONDS = 3
const ANIMATED_FALLBACK_SECONDS = 2
const TARGET_MAX_BYTES = 500 * 1024
const MAX_INPUT_BYTES = 15 * 1024 * 1024
const MAX_OUTPUT_BYTES = 5 * 1024 * 1024
const MAX_STDERR_BYTES = 64 * 1024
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
      stdio: ['pipe', 'pipe', 'pipe']
    })

    let stdout = []
    let stdoutBytes = 0
    let stderr = Buffer.alloc(0)
    let settled = false
    const finish = (error, output) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutId)
      if (error) reject(error)
      else resolve(output)
    }

    const timeoutId = setTimeout(() => {
      ffmpeg.kill('SIGKILL')
      finish(new StickerError('CONVERSION_FAILED', 'ffmpeg timed out'))
    }, timeoutMs)

    ffmpeg.on('close', (code) => {
      if (settled) return
      if (code === 0) {
        finish(null, Buffer.concat(stdout))
      } else {
        finish(new StickerError(
          'CONVERSION_FAILED',
          stderr.toString().trim() || `ffmpeg exited with code ${code}`
        ))
      }
    })

    ffmpeg.on('error', (err) => {
      if (err.code === 'ENOENT') {
        finish(new StickerError('FFMPEG_MISSING', 'ffmpeg binary not found on PATH'))
      } else {
        finish(new StickerError('CONVERSION_FAILED', err.message))
      }
    })

    ffmpeg.stdout.on('data', (chunk) => {
      if (settled) return
      stdoutBytes += chunk.length
      if (stdoutBytes > MAX_OUTPUT_BYTES) {
        ffmpeg.kill('SIGKILL')
        finish(new StickerError('TOO_LARGE', 'Converted sticker exceeded the output size limit'))
        return
      }
      stdout.push(chunk)
    })

    ffmpeg.stderr.on('data', (chunk) => {
      stderr = Buffer.concat([stderr, chunk]).subarray(-MAX_STDERR_BYTES)
    })

    ffmpeg.stdin.on('error', (err) => {
      /* EPIPE/EOF just mean ffmpeg stopped reading early, which is expected
       * whenever -t trims a longer input. The close handler decides success
       * from the exit code, so these are not failures. */
      if (err.code === 'EPIPE' || err.code === 'EOF') return
      ffmpeg.kill('SIGKILL')
      finish(new StickerError('CONVERSION_FAILED', err.message))
    })

    if (inputBuffer) {
      try {
        ffmpeg.stdin.end(inputBuffer)
      } catch (error) {
        ffmpeg.kill('SIGKILL')
        finish(new StickerError('CONVERSION_FAILED', error.message))
      }
    } else {
      ffmpeg.stdin.end()
    }
  })
}

function buildStaticArgs(quality = 60) {
  return [
    '-i', 'pipe:0',
    '-vf', `scale=${MAX_DIM}:${MAX_DIM}:force_original_aspect_ratio=decrease,pad=${MAX_DIM}:${MAX_DIM}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=rgba`,
    '-c:v', 'libwebp', '-lossless', '0', '-q:v', String(quality),
    '-f', 'webp', '-y', 'pipe:1'
  ]
}

function buildAnimatedArgs() {
  return [
    '-i', 'pipe:0',
    '-t', String(ANIMATED_SECONDS),
    '-vf', `fps=10,scale=${MAX_DIM}:${MAX_DIM}:force_original_aspect_ratio=decrease,pad=${MAX_DIM}:${MAX_DIM}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
    '-loop', '0', '-an', '-fps_mode', 'passthrough', '-c:v', 'libwebp', '-lossless', '0', '-q:v', '50',
    '-f', 'webp', '-y', 'pipe:1'
  ]
}

function buildAnimatedLowQualityArgs() {
  return [
    '-i', 'pipe:0',
    '-t', String(ANIMATED_FALLBACK_SECONDS),
    '-vf', `fps=8,scale=${MAX_DIM}:${MAX_DIM}:force_original_aspect_ratio=decrease,pad=${MAX_DIM}:${MAX_DIM}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
    '-loop', '0', '-an', '-fps_mode', 'passthrough', '-c:v', 'libwebp', '-lossless', '0', '-q:v', '30',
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
    const args = animated ? buildAnimatedArgs() : buildStaticArgs()
    result = await runFfmpegArgs(args, buffer)
  } catch (err) {
    lastError = err
    if (err.code === 'FFMPEG_MISSING') throw err
  }

  if (!animated && result && result.length > TARGET_MAX_BYTES) {
    try {
      const retryResult = await runFfmpegArgs(buildStaticArgs(40), buffer)
      if (retryResult.length < result.length) result = retryResult
    } catch {
      // Keep the first result and report the size limit below.
    }
  }

  // If animated result too large, retry with lower quality
  if (animated && result && result.length > TARGET_MAX_BYTES) {
    try {
      const lowArgs = buildAnimatedLowQualityArgs()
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

  if (!result || result.length === 0) {
    throw lastError || new StickerError('CONVERSION_FAILED', 'ffmpeg produced no output')
  }

  if (result.length > TARGET_MAX_BYTES) {
    throw new StickerError(
      'TOO_LARGE',
      `${animated ? 'Animated' : 'Static'} sticker exceeds ${TARGET_MAX_BYTES / 1024}KB limit`
    )
  }

  return result
}

export { StickerError, toSticker }