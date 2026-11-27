import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { clientKey, rateLimit } from './security.mjs'

test('rateLimit blocks excess requests and recovers after the window', () => {
  const key = `security-test-${randomUUID()}`
  const originalNow = Date.now
  let now = 1_000
  Date.now = () => now

  try {
    assert.equal(rateLimit(key, 2, 20).allowed, true)
    assert.equal(rateLimit(key, 2, 20).allowed, true)

    const blocked = rateLimit(key, 2, 20)
    assert.equal(blocked.allowed, false)
    assert.equal(blocked.remaining, 0)
    assert.ok(blocked.retryAfter > 0)

    now += 21
    assert.equal(rateLimit(key, 2, 20).allowed, true)
  } finally {
    Date.now = originalNow
  }
})

test('clientKey uses the server-resolved IP, not an untrusted forwarded header', () => {
  assert.equal(
    clientKey({
      ip: '192.0.2.10',
      headers: { 'x-forwarded-for': '198.51.100.20' }
    }),
    '192.0.2.10'
  )
})
