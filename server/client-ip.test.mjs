/* -------------------------------------------------------------------------- */
/* X: CLIENT IP / PROXY TRUST                                                 */
/*                                                                            */
/* The public pairing endpoints are rate limited per client IP. Behind the    */
/* deployment front end every request arrives from the proxy, so the trust     */
/* decision must be explicit, must never accept arbitrary forwarding headers   */
/* and must keep working when no proxy is configured.                         */
/* -------------------------------------------------------------------------- */

import test from 'node:test'
import assert from 'node:assert/strict'

import Fastify from 'fastify'

import { clientKey, normalizeClientIp, resolveTrustProxy } from './security.mjs'

/* Minimal app exposing only what the limiter sees. */
function buildApp(trustProxy) {
  const app = Fastify({ trustProxy })

  app.get('/who', async (req) => ({ key: clientKey(req), ip: req.ip }))

  return app
}

async function probe(trustProxy, { remoteAddress, forwardedFor, forwarded }) {
  const app = buildApp(trustProxy)
  const headers = {}

  if (forwardedFor !== undefined) headers['x-forwarded-for'] = forwardedFor
  if (forwarded !== undefined) headers['x-forwarded'] = forwarded

  try {
    const res = await app.inject({ method: 'GET', url: '/who', remoteAddress, headers })
    return res.json()
  } finally {
    await app.close()
  }
}

/* -------------------------------------------------------------------------- */
/* Configuration parsing                                                      */
/* -------------------------------------------------------------------------- */

test('proxy trust is disabled unless it is explicitly configured', () => {
  assert.equal(resolveTrustProxy(undefined), false)
  assert.equal(resolveTrustProxy(''), false)
  assert.equal(resolveTrustProxy('false'), false)
  assert.equal(resolveTrustProxy('FALSE'), false)
})

test('blanket proxy trust is refused', () => {
  for (const value of ['true', 'TRUE', '*', 'all']) {
    assert.equal(resolveTrustProxy(value), false, `expected ${value} to be refused`)
  }
})

test('explicit proxy ranges and presets are accepted', () => {
  assert.deepEqual(resolveTrustProxy('10.0.0.0/8'), ['10.0.0.0/8'])
  assert.deepEqual(
    resolveTrustProxy('10.0.0.0/8, 172.16.0.0/12 ,::1/128'),
    ['10.0.0.0/8', '172.16.0.0/12', '::1/128']
  )
  assert.deepEqual(resolveTrustProxy('loopback'), ['127.0.0.1/8', '::1/128'])
  assert.deepEqual(resolveTrustProxy('uniquelocal'), ['uniquelocal'])
})

test('malformed entries cause entire config rejection', () => {
  // A valid CIDR next to nonsense must be rejected entirely
  assert.equal(resolveTrustProxy('10.0.0.0/8,nonsense'), false, '10.0.0.0/8,nonsense returns false')
  assert.equal(resolveTrustProxy('nonsense,10.0.0.0/8'), false, 'nonsense,10.0.0.0/8 returns false')
  // Empty entry in the list rejects the entire config
  assert.equal(resolveTrustProxy('10.0.0.0/8,,172.16.0.0/12'), false, '10.0.0.0/8,,172.16.0.0/12 returns false')
})

test('valid single CIDR remains accepted', () => {
  assert.deepEqual(resolveTrustProxy('10.0.0.0/8'), ['10.0.0.0/8'])
})

test('valid multiple CIDRs remain accepted', () => {
  assert.deepEqual(
    resolveTrustProxy('10.0.0.0/8,172.16.0.0/12,::1/128'),
    ['10.0.0.0/8', '172.16.0.0/12', '::1/128']
  )
})

test('invalid CIDRs still return false', () => {
  assert.equal(resolveTrustProxy('10.0.0.0/99'), false)
  assert.equal(resolveTrustProxy('2001:db8::/200'), false)
})

test('invalid configuration never causes Fastify initialization to crash', async () => {
  const configured = resolveTrustProxy('10.0.0.0/99')

  assert.equal(configured, false)

  const app = Fastify({ trustProxy: configured })
  app.get('/who', async (req) => ({ key: clientKey(req) }))

  try {
    const res = await app.inject({
      method: 'GET',
      url: '/who',
      remoteAddress: '198.51.100.9',
      headers: { 'x-forwarded-for': '203.0.113.77' }
    })

    assert.equal(res.statusCode, 200, 'Fastify did not crash')
    assert.equal(res.json().key, '198.51.100.9', 'no proxy is trusted when config is invalid')
  } finally {
    await app.close()
  }
})

test('an invalid CIDR falls back to trusting no proxy', () => {
  assert.equal(resolveTrustProxy('10.0.0.0/99'), false)
  assert.equal(resolveTrustProxy('10.0.0.0/8,10.0.0.0/99'), false, 'one bad entry disables trust entirely')
  assert.equal(resolveTrustProxy('2001:db8::/200'), false)
})

test('an invalid IP falls back to trusting no proxy', () => {
  assert.equal(resolveTrustProxy('999.1.1.1/8'), false)
  assert.equal(resolveTrustProxy('10.0.0.0/33'), false, 'IPv4 prefixes stop at /32')
})

test('an invalid configuration cannot crash Fastify initialisation', async () => {
  const configured = resolveTrustProxy('10.0.0.0/99')

  assert.equal(configured, false)

  const app = Fastify({ trustProxy: configured })
  app.get('/who', async (req) => ({ key: clientKey(req) }))

  try {
    const res = await app.inject({
      method: 'GET',
      url: '/who',
      remoteAddress: '198.51.100.9',
      headers: { 'x-forwarded-for': '203.0.113.77' }
    })

    assert.equal(res.statusCode, 200)
    assert.equal(res.json().key, '198.51.100.9', 'no proxy is trusted')
  } finally {
    await app.close()
  }
})

test('client IPs are canonicalised before bucketing', () => {
  assert.equal(normalizeClientIp('203.0.113.9'), '203.0.113.9')
  assert.equal(normalizeClientIp('::ffff:203.0.113.9'), '203.0.113.9')
  assert.equal(normalizeClientIp('[2001:DB8::1]'), '2001:db8::1')
  assert.equal(normalizeClientIp('fe80::1%eth0'), 'fe80::1')
  assert.equal(normalizeClientIp(' 203.0.113.9 '), '203.0.113.9')
  assert.equal(normalizeClientIp(''), null)
  assert.equal(normalizeClientIp('not-an-ip'), null)
  assert.equal(clientKey({ ip: undefined }), 'unknown')
})


/* -------------------------------------------------------------------------- */
/* Request handling                                                           */
/* -------------------------------------------------------------------------- */

test('a direct connection without a configured proxy ignores forwarding headers', async () => {
  const result = await probe(resolveTrustProxy(undefined), {
    remoteAddress: '198.51.100.9',
    forwardedFor: '203.0.113.77',
    forwarded: '203.0.113.77'
  })

  assert.equal(result.key, '198.51.100.9', 'the socket address is authoritative')
})

test('a request through a trusted proxy uses the forwarded client IP', async () => {
  const result = await probe(resolveTrustProxy('10.0.0.0/8'), {
    remoteAddress: '10.1.2.3',
    forwardedFor: '203.0.113.9'
  })

  assert.equal(result.key, '203.0.113.9')
})

test('an untrusted source cannot set the client IP with a forwarding header', async () => {
  const result = await probe(resolveTrustProxy('10.0.0.0/8'), {
    remoteAddress: '198.51.100.9',
    forwardedFor: '203.0.113.77'
  })

  assert.equal(result.key, '198.51.100.9', 'headers from outside the proxy range are ignored')

test('a spoofed hop prepended by the client is discarded', async () => {
  const result = await probe(resolveTrustProxy('10.0.0.0/8'), {
    remoteAddress: '10.1.2.3',
    /* attacker sent "1.1.1.1"; the real proxy appended the true address */
    forwardedFor: '1.1.1.1, 203.0.113.9'
  })

  assert.equal(result.key, '203.0.113.9', 'only the right-most untrusted hop counts')
})

test('multiple trusted proxy hops are skipped correctly', async () => {
  const result = await probe(resolveTrustProxy('10.0.0.0/8,172.16.0.0/12'), {
    remoteAddress: '10.1.2.3',
    forwardedFor: '1.1.1.1, 198.51.100.9, 172.16.0.9'
  })

  assert.equal(result.key, '198.51.100.9', 'trusted hops are walked through')
})

test('IPv4-mapped proxy addresses still resolve to a stable client key', async () => {
  const result = await probe(resolveTrustProxy('127.0.0.1/8'), {
    remoteAddress: '::ffff:127.0.0.1',
    forwardedFor: '::ffff:203.0.113.9'
  })

  assert.equal(result.key, '203.0.113.9')
})

/* -------------------------------------------------------------------------- */
/* Rate-limit isolation                                                       */
/* -------------------------------------------------------------------------- */

test('per-IP limit buckets stay isolated between real client IPs', async () => {
  const app = buildApp(resolveTrustProxy('10.0.0.0/8'))
  const seen = []

  app.get('/limited', async (req) => {
    const key = clientKey(req)
    seen.push(key)
    return { key }
  })

  try {
    const first = await app.inject({
      method: 'GET',
      url: '/limited',
      remoteAddress: '10.1.2.3',
      headers: { 'x-forwarded-for': '203.0.113.9' }
    })

    const second = await app.inject({
      method: 'GET',
      url: '/limited',
      remoteAddress: '10.1.2.3',
      headers: { 'x-forwarded-for': '203.0.113.10' }
    })

    /* two customers share a proxy but never a limiter bucket */
    assert.equal(first.json().key, '203.0.113.9')
    assert.equal(second.json().key, '203.0.113.10')
    assert.deepEqual(seen, ['203.0.113.9', '203.0.113.10'])
  } finally {
    await app.close()
  }
})

})
