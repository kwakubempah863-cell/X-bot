/* -------------------------------------------------------------------------- */
/* Sticker service — static & animated WEBP conversion via FFmpeg             */
/* -------------------------------------------------------------------------- */

import { spawn } from 'node:child_process'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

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

function runFfmpegArgs(args, inputBuffer = null, timeoutMs = FFMPEG_TIMEOUT_MS, outputPath = null) {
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

    ffmpeg.on('close', async (code) => {
      if (settled) return

      if (code !== 0) {
        finish(new StickerError(
          'CONVERSION_FAILED',
          stderr.toString().trim() || `ffmpeg exited with code ${code}`
        ))
        return
      }

      if (!outputPath) {
        finish(null, Buffer.concat(stdout))
        return
      }

      /* A seekable target is what lets ffmpeg fill in the RIFF and ANMF
       * lengths, so read the finished file back as the sticker. */
      try {
        const stat = await fsp.stat(outputPath)
        if (!stat.size) {
          finish(new StickerError('CONVERSION_FAILED', 'ffmpeg produced no output'))
          return
        }
        if (stat.size > MAX_OUTPUT_BYTES) {
          finish(new StickerError('TOO_LARGE', 'Converted sticker exceeded the output size limit'))
          return
        }
        finish(null, await fsp.readFile(outputPath))
      } catch (error) {
        finish(new StickerError('CONVERSION_FAILED', error.message))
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

/* Progressively cheaper encodes for animated stickers: quality first, then fps,
 * then resolution, and finally a shorter trim — whichever rung fits under
 * TARGET_MAX_BYTES wins.
 *   0: 512px 10fps q50   1: 512px 10fps q20   2: 512px 8fps q20
 *   3: 384px  8fps q20   4: 256px  6fps q20   5: 256px 6fps q20 + 2s trim */
function buildAdaptiveAnimatedArgs(attempt = 0, outputPath = 'pipe:1') {
  const dim = attempt >= 3 ? (attempt === 3 ? 384 : 256) : MAX_DIM
  const fps = attempt >= 4 ? 6 : (attempt >= 2 ? 8 : 10)
  const quality = attempt >= 1 ? 20 : 50
  const seconds = attempt >= 5 ? ANIMATED_FALLBACK_SECONDS : ANIMATED_SECONDS

  return [
    '-i', 'pipe:0',
    '-t', String(seconds),
    '-vf', `fps=${fps},scale=${dim}:${dim}:force_original_aspect_ratio=decrease,pad=${dim}:${dim}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
    '-loop', '0', '-an', '-fps_mode', 'passthrough', '-c:v', 'libwebp', '-lossless', '0', '-q:v', String(quality),
    '-f', 'webp', '-y', outputPath
  ]
}

/* ffmpeg cannot back-patch the RIFF length when it streams animated WebP to a
 * pipe, so it leaves the size field at zero and strict demuxers reject the file
 * outright. Repair it once, right after conversion. */
function normalizeWebpHeader(buffer) {
  if (
    buffer
    && buffer.length > 12
    && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    && buffer.readUInt32LE(4) === 0
  ) {
    buffer.writeUInt32LE(buffer.length - 8, 4)
  }

  return buffer
}

async function toSticker(buffer, { animated = false } = {}) {
  if (!buffer || !Buffer.isBuffer(buffer)) {
    throw new StickerError('UNSUPPORTED', 'No input buffer provided')
  }

  if (buffer.length > MAX_INPUT_BYTES) {
    throw new StickerError('TOO_LARGE', `Source exceeds ${MAX_INPUT_BYTES / (1024 * 1024)}MB limit`)
  }

  /* ---- animated: walk down quality/fps/size until it fits ---- */
  if (animated) {
    const source = buffer
    /* ffmpeg can only back-patch the RIFF length and the ANMF frame sizes when
     * the output is seekable, so the animated encode goes to a temp file. */
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xbot-sticker-'))
    const outputPath = path.join(tempDir, 'sticker.webp')
    let lastError = null

    try {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        try {
          const output = await runFfmpegArgs(
            buildAdaptiveAnimatedArgs(attempt, outputPath),
            source,
            FFMPEG_TIMEOUT_MS,
            outputPath
          )

          if (output.length > 0 && output.length <= TARGET_MAX_BYTES) {
            return normalizeWebpHeader(output)
          }

          lastError = new StickerError(
            'TOO_LARGE',
            `Animated sticker exceeds ${TARGET_MAX_BYTES / 1024}KB limit at attempt ${attempt}`
          )
        } catch (error) {
          if (error.code === 'FFMPEG_MISSING') throw error
          lastError = error
        }

        /* Never let the next attempt reuse a stale file. */
        await fsp.rm(outputPath, { force: true }).catch(() => {})
      }

      /* Surface a real conversion failure if that is what killed every attempt;
       * otherwise report the size limit. */
      if (lastError && lastError.code !== 'TOO_LARGE') throw lastError
      throw new StickerError(
        'TOO_LARGE',
        `Animated sticker exceeds ${TARGET_MAX_BYTES / 1024}KB limit even after compression`
      )
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  /* ---- static ---- */
  let result
  let lastError

  try {
    result = await runFfmpegArgs(buildStaticArgs(), buffer)
  } catch (err) {
    lastError = err
    if (err.code === 'FFMPEG_MISSING') throw err
  }

  if (result && result.length > TARGET_MAX_BYTES) {
    try {
      const retryResult = await runFfmpegArgs(buildStaticArgs(40), buffer)
      if (retryResult.length < result.length) result = retryResult
    } catch {
      // Keep the first result and report the size limit below.
    }
  }

  if (!result || result.length === 0) {
    throw lastError || new StickerError('CONVERSION_FAILED', 'ffmpeg produced no output')
  }

  if (result.length > TARGET_MAX_BYTES) {
    throw new StickerError(
      'TOO_LARGE',
      `Static sticker exceeds ${TARGET_MAX_BYTES / 1024}KB limit`
    )
  }

  return normalizeWebpHeader(result)
}

export { StickerError, toSticker }