import crypto from 'node:crypto'

const buckets = new Map()
const configuredWindow = Number(process.env.X_RATE_WINDOW_MS)
const configuredLimit = Number(process.env.X_RATE_MAX)
const WINDOW_MS = Number.isFinite(configuredWindow) && configuredWindow > 0
  ? configuredWindow
  : 60_000
const MAX_REQUESTS = Number.isFinite(configuredLimit) && configuredLimit > 0
  ? Math.max(1, Math.floor(configuredLimit))
  : 120
const MAX_BUCKETS = 10_000
let nextSweepAt = 0

export function rateLimit(key, limit=MAX_REQUESTS, windowMs=WINDOW_MS) {
  const now = Date.now()
  const safeWindow = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : WINDOW_MS
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : MAX_REQUESTS
  const bucketKey = String(key || 'unknown')

  if (now >= nextSweepAt) {
    for (const [existingKey, timestamps] of buckets) {
      if (!timestamps.length || now - timestamps[timestamps.length - 1] >= safeWindow) {
        buckets.delete(existingKey)
      }
    }
    nextSweepAt = now + Math.min(safeWindow, 60_000)
  }

  const previous = buckets.get(bucketKey) || []
  const fresh = previous.filter((timestamp) => now - timestamp < safeWindow)

  if (!previous.length && buckets.size >= MAX_BUCKETS) {
    const oldestKey = buckets.keys().next().value
    if (oldestKey !== undefined) buckets.delete(oldestKey)
  }

  const allowed = fresh.length < safeLimit
  if (allowed) fresh.push(now)

  buckets.delete(bucketKey)
  buckets.set(bucketKey, fresh)

  const retryAfter = allowed
    ? 0
    : Math.max(1, Math.ceil((safeWindow - (now - fresh[0])) / 1000))

  return {
    allowed,
    remaining: Math.max(0, safeLimit - fresh.length),
    retryAfter
  }
}
export function clientKey(req) { return String(req.ip || 'unknown') }
export function secureEqual(a,b){const x=Buffer.from(String(a||''));const y=Buffer.from(String(b||''));return x.length===y.length&&crypto.timingSafeEqual(x,y)}
export function requireApiKey(req,reply){
  const configured=process.env.X_API_KEY
  if(!configured) return true
  const supplied=req.headers['x-api-key'] || (String(req.headers.authorization||'').startsWith('Bearer ')?String(req.headers.authorization).slice(7):'')
  if(secureEqual(supplied,configured)) return true
  reply.code(401).send({error:'Unauthorized'})
  return false
}
export function securityHeaders(reply){
  reply.header('X-Content-Type-Options','nosniff').header('X-Frame-Options','DENY').header('Referrer-Policy','no-referrer').header('Permissions-Policy','camera=(),microphone=(),geolocation=()')
}
