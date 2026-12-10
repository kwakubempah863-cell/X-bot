import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createTenantPairingService,
  normalizePhoneNumber,
  phoneDigitsFromJid,
  capabilityMatches,
  hashPairingCapability,
  isPlaceholderPairingOwner,
  pairingPlaceholderDigits,
  pairingPlaceholderOwner
} from './tenant-pairing.mjs'

import { canonicalizePhoneJid } from './db.mjs'
import { rateLimit as sharedRateLimit } from './security.mjs'

let setupSeq = 0

/* The exact shape `configureSuccessfulPairing()` persists (Buffers survive the
 * BufferJSON round-trip used by the real auth store). */
function pairSuccessAccount() {
  return {
    details: Buffer.from('signed-device-identity-details'),
    accountSignature: Buffer.from('account-signature'),
    deviceSignature: Buffer.from('device-signature')
  }
}

function fakeRuntime({ creds, wsOpen = true, code = 'ABCD1234', codeError = false } = {}) {
  const state = { status: 'connecting', lastError: null }
  const persisted = creds || { registered: false, me: null }

  const runtime = {
    sock: { ws: { isOpen: wsOpen }, user: null },
    identityVerifier: null,
    requestedNumbers: [],
    status: state,
    async pairingCode(number) {
      runtime.requestedNumbers.push(number)
      if (codeError) throw new Error('pairing rejected by transport')

      /*
       * Baileys pre-seeds `creds.me` with the *requested* number and leaves
       * `registered` false. This is exactly the untrustworthy identity the
       * service must refuse to accept.
       */
      persisted.me = { id: `${number}@s.whatsapp.net` }
      persisted.registered = false

      return code
    },
    getStatus: () => ({
      status: state.status,
      connectedJid: runtime.sock.user?.id || null,
      lastError: state.lastError
    }),
    async verifyAndActivate() {
      if (!runtime.sock || runtime.sock.ws?.isOpen !== true) return false

      const verdict = runtime.identityVerifier
        ? await runtime.identityVerifier(runtime.sock.user?.id || null)
        : { ok: true }

      if (!verdict?.ok) {
        if (verdict?.temporary) {
          state.status = 'verifying'
          return false
        }

        runtime.markVerificationFailed(verdict?.reason)
        return false
      }

      state.status = 'connected'
      return true
    },
    /* Server-authenticated link: registered creds carrying the real device JID. */
    link(jid) {
      runtime.sock.user = { id: jid }
      persisted.me = { id: jid }
      persisted.registered = true
      state.status = 'connected'
    },
    /*
     * Pair-success processed, registration notification not (yet) delivered:
     * authenticated `me.id` plus the account material only
     * `configureSuccessfulPairing()` writes.
     */
    linkPairSuccess(jid, { registered = false } = {}) {
      runtime.sock.user = { id: jid }
      persisted.me = { id: jid }
      persisted.account = pairSuccessAccount()
      persisted.registered = registered
      state.status = 'connected'
    },
    /* Registered, but the identity is LID-only and cannot be matched. */
    linkUnidentifiable(jid = '99887766554433@lid') {
      runtime.sock.user = { id: jid }
      persisted.me = { id: jid }
      persisted.registered = true
      state.status = 'connected'
    },
    /* Socket is open with only the pre-seeded (unregistered) identity. */
    openUnregistered() {
      state.status = 'connected'
    },
    /* Runtime guard rejected the linked identity. */
    markVerificationFailed(reason = 'identity_mismatch') {
      state.status = 'verification_failed'
      state.lastError = reason
    },
    /* Runtime stopped for good (logged out / error). */
    markTerminal(status = 'logged_out', message = null) {
      state.status = status
      state.lastError = message
    },
    fail(message = 'socket closed') {
      state.lastError = message
      state.status = 'close'
    }
  }

  return runtime
}

function setup(options = {}) {
  setupSeq += 1
  const clock = { value: 1_760_000_000_000 }
  const calls = {
    created: [],
    started: [],
    stopped: [],
    deleted: [],
    authDeleted: [],
    markedConnected: [],
    owned: []
  }

  const tenants = new Map([
    ['default', { id: 'default', owner_jid: 'admin@s.whatsapp.net', status: 'connected' }]
  ])
  const runtimes = new Map()
  /* Persisted auth rows, keyed by Baileys session id. */
  const authRows = new Map()
  let lateWriteScheduled = false

  const credsFor = (tenantId) => {
    const key = `x-bot-${tenantId}`
    if (!authRows.has(key)) authRows.set(key, { registered: false, me: null })
    return authRows.get(key)
  }

  const botManager = {
    async start(tenantId) {
      calls.started.push(tenantId)
      if (options.failStart) throw new Error('runtime start failed')
      if (options.startDelayMs) {
        await new Promise((resolve) => { setTimeout(resolve, options.startDelayMs) })
      }

      const creds = credsFor(tenantId)
      const runtime = options.runtimeFactory
        ? options.runtimeFactory(tenantId, creds)
        : fakeRuntime({ creds })

      runtimes.set(tenantId, runtime)
      return runtime
    },
    async stop(tenantId) {
      calls.stopped.push(tenantId)

      /* Deterministic hook: hold cleanup inside the lifecycle lock. */
      if (options.stopGate) await options.stopGate.promise

      const existed = runtimes.has(tenantId)
      runtimes.delete(tenantId)
      return existed
    },
    get: (tenantId) => runtimes.get(tenantId) || null,
    has: (tenantId) => runtimes.has(tenantId)
  }

  const store = {
    createTenant({ id, ownerJid, displayName, authFolder, notes }) {
      if (options.failTenantCreate) throw new Error('insert failed')
      const tenant = {
        id,
        owner_jid: canonicalizePhoneJid(ownerJid) || ownerJid,
        display_name: displayName,
        auth_folder: authFolder, notes, status: 'pending',
        created_at: new Date(clock.value).toISOString()
      }
      tenants.set(id, tenant)
      calls.created.push(id)
      return tenant
    },
    getTenant: (id) => tenants.get(id) || null,
    listTenants: () => [...tenants.values()],
    getTenantByOwner(jid) {
      const canonical = canonicalizePhoneJid(jid)
      return [...tenants.values()].find((t) => (
        t.owner_jid === jid ||
        (canonical && (t.owner_jid === canonical || canonicalizePhoneJid(t.owner_jid) === canonical))
      )) || null
    },
    deleteTenant(id) {
      calls.deleted.push(id)
      tenants.delete(id)
    },
    markTenantConnected(id) {
      calls.markedConnected.push(id)

      /* Failure injection for the durability tests (counts attempts). */
      if (options.failMarkConnected) throw new Error('status write failed')

      if (options.failMarkConnectedTimes
        && calls.markedConnected.length <= options.failMarkConnectedTimes) {
        throw new Error('status write failed')
      }

      if (options.failMarkConnectedAfter
        && calls.markedConnected.length > options.failMarkConnectedAfter) {
        throw new Error('status write failed')
      }

      const tenant = tenants.get(id)
      if (tenant) tenant.status = 'connected'
      return tenant
    },
    markTenantDisconnected(id) {
      const tenant = tenants.get(id)
      if (tenant) tenant.status = 'disconnected'
      return tenant
    },
    setTenantOwner(id, jid) {
      if (options.failOwnerBind) throw new Error('owner update failed')

      const stored = canonicalizePhoneJid(jid) || String(jid)
      const tenant = tenants.get(id)

      /* tenants.owner_jid is UNIQUE in the real schema */
      for (const other of tenants.values()) {
        if (other.id !== id && other.owner_jid === stored) {
          throw new Error('UNIQUE constraint failed: tenants.owner_jid')
        }
      }

      calls.owned.push([id, stored])
      if (tenant) tenant.owner_jid = stored
      return tenant
    }
  }

  const authStore = {
    sessionIdFor: (tenantId) => `x-bot-${tenantId}`,
    async readCreds(sessionKey) {
      if (options.credsReadDelayMs) {
        await new Promise((resolve) => { setTimeout(resolve, options.credsReadDelayMs) })
      }
      if (options.failCredsRead) throw new Error('pg read failed')
      const row = authRows.get(sessionKey)
      return row ? JSON.parse(JSON.stringify(row)) : null
    },
    async countSession(sessionKey) {
      return authRows.has(sessionKey) ? 1 : 0
    },
    async deleteSession(sessionKey) {
      if (options.failAuthCleanup) throw new Error('pg down')

      calls.authDeleted.push(sessionKey)
      authRows.delete(sessionKey)

      /* A credential write that was already in flight lands after the delete. */
      if (options.lateCredWriteMs && !lateWriteScheduled) {
        lateWriteScheduled = true
        setTimeout(() => {
          authRows.set(sessionKey, { registered: true, me: { id: 'stale@s.whatsapp.net' } })
        }, options.lateCredWriteMs)
      }

      return 1
    }
  }

  const service = createTenantPairingService({
    botManager,
    store,
    authStore,
    now: () => clock.value,
    logger: { log() {}, warn() {}, error() {} },
    /* The real limiter, namespaced per test so buckets never leak between
     * test cases (the production instance is module-global by design). */
    rateLimit: (key, limit, windowMs) => sharedRateLimit(`t${setupSeq}:${key}`, limit, windowMs),
    ttlMs: options.ttlMs,
    readyTimeoutMs: 0,
    watchIntervalMs: 60_000,
    identityGraceMs: options.identityGraceMs,
    maxPending: options.maxPending,
    limits: options.limits
  })

  return { service, calls, tenants, runtimes, clock, botManager, store, authStore, authRows }
}


/* -------------------------------------------------------------------------- */
/* Validation primitives                                                     */
/* -------------------------------------------------------------------------- */

test('phone validation accepts E.164 and rejects guessing', () => {
  assert.deepEqual(normalizePhoneNumber('+233 50 123 4567'), {
    ok: true, e164: '+233501234567', digits: '233501234567'
  })

  assert.equal(normalizePhoneNumber('233501234567').reason, 'missing_country_code')
  assert.equal(normalizePhoneNumber('+0501234567').reason, 'invalid_country_code')
  assert.equal(normalizePhoneNumber('+1234567').reason, 'too_short')
  assert.equal(normalizePhoneNumber('+12345678901234567').reason, 'too_long')
  assert.equal(normalizePhoneNumber('+1234567890123456789012345').reason, 'too_long')
  assert.equal(normalizePhoneNumber('+abcdefghij').reason, 'malformed')
  assert.equal(normalizePhoneNumber('').reason, 'empty')
  assert.equal(normalizePhoneNumber(null).reason, 'empty')
  assert.equal(normalizePhoneNumber('+11111111111').reason, 'malformed')
})

test('identity parsing only trusts phone-addressed JIDs', () => {
  assert.equal(phoneDigitsFromJid('233501234567:12@s.whatsapp.net'), '233501234567')
  assert.equal(phoneDigitsFromJid('233501234567@s.whatsapp.net'), '233501234567')
  assert.equal(phoneDigitsFromJid('99887766554433@lid'), null)
  assert.equal(phoneDigitsFromJid(''), null)
  assert.equal(phoneDigitsFromJid(null), null)
  assert.equal(phoneDigitsFromJid('12345@s.whatsapp.net'), null)
})

test('capability comparison is hash based', () => {
  const capability = 'client-secret-capability'

  assert.equal(capabilityMatches(hashPairingCapability(capability), capability), true)
  assert.equal(capabilityMatches(hashPairingCapability(capability), 'other'), false)
  assert.equal(capabilityMatches(hashPairingCapability(capability), undefined), false)
  assert.equal(capabilityMatches(null, capability), false)
})

/* -------------------------------------------------------------------------- */
/* 1. Valid request                                                          */
/* -------------------------------------------------------------------------- */

test('a valid international number starts an isolated pairing session', async () => {
  const { service, calls, runtimes } = setup()

  const result = await service.start({ phone: PHONE, displayName: 'Kofi', clientIp: '203.0.113.9' })

  assert.equal(result.ok, true)
  assert.equal(result.phone, PHONE)
  assert.match(result.sessionId, /^[a-f0-9]{32}$/)
  assert.ok(result.capability.length >= 40)
  assert.equal(service.pendingCount(), 1)

  const tenantId = calls.created[0]
  assert.ok(tenantId.startsWith('t_'))
  assert.equal(typeof runtimes.get(tenantId).identityVerifier, 'function', 'runtime must be guarded')
})

/* -------------------------------------------------------------------------- */
/* 2. Invalid number                                                         */
/* -------------------------------------------------------------------------- */

test('invalid numbers are rejected before anything is created', async () => {
  const { service, calls } = setup()

  for (const phone of ['', '233501234567', '+0501234567', '+123', '+1234567890123456', 'call me']) {
    const result = await service.start({ phone })
    assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(phone)}`)
    assert.equal(result.status, 400)
  }

  assert.equal(calls.created.length, 0)
  assert.equal(service.pendingCount(), 0)
})

/* -------------------------------------------------------------------------- */
/* 3 + 4. Independent runtime, never the admin runtime                       */
/* -------------------------------------------------------------------------- */

test('each session gets its own tenant and runtime', async () => {
  const { service, calls } = setup()

  const first = await service.start({ phone: '+233501234567' })
  const second = await service.start({ phone: '+233551112223' })

  assert.equal(first.ok && second.ok, true)
  assert.notEqual(calls.created[0], calls.created[1])
  assert.deepEqual(calls.started, calls.created)
})

test('the default/admin tenant is never used for customer pairing', async () => {
  const { service, calls } = setup()

  await service.start({ phone: PHONE })

  assert.ok(!calls.started.includes('default'))
  assert.ok(!calls.created.includes('default'))
})


/* -------------------------------------------------------------------------- */
/* 5 + 6 + 7. Capability                                                     */
/* -------------------------------------------------------------------------- */

test('the pairing code is only released with the right capability', async () => {
  const { service } = setup()
  const started = await service.start({ phone: PHONE })

  assert.equal((await service.requestCode(started.sessionId, undefined)).status, 401)
  assert.equal((await service.requestCode(started.sessionId, 'not-the-capability')).status, 401)

  const ok = await service.requestCode(started.sessionId, started.capability)
  assert.equal(ok.ok, true)
  assert.equal(ok.code, 'ABCD1234')
})

test('one session capability cannot read another session', async () => {
  const { service } = setup()

  const first = await service.start({ phone: '+233501234567' })
  const second = await service.start({ phone: '+233551112223' })

  assert.equal((await service.requestCode(second.sessionId, first.capability)).status, 401)
  assert.equal((await service.getStatus(second.sessionId, first.capability)).status, 401)
  assert.equal((await service.cancel(second.sessionId, first.capability)).status, 401)

  assert.equal(service.pendingCount(), 2, 'neither session was disturbed')
})

/* -------------------------------------------------------------------------- */
/* 8. Code generation failure                                                */
/* -------------------------------------------------------------------------- */

test('a failed code request is reported and the session survives', async () => {
  const { service } = setup({ runtimeFactory: () => fakeRuntime({ codeError: true }) })

  const started = await service.start({ phone: PHONE })
  const result = await service.requestCode(started.sessionId, started.capability)

  assert.equal(result.ok, false)
  assert.equal(result.status, 502)
  assert.equal(service.pendingCount(), 1, 'the customer can retry')
})

/* -------------------------------------------------------------------------- */
/* 9. Successful connection with matching identity                           */
/* -------------------------------------------------------------------------- */

test('a matching linked identity marks the tenant connected', async () => {
  const { service, calls, runtimes, store, tenants } = setup()

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]
  const runtime = runtimes.get(tenantId)

  const code = await service.requestCode(started.sessionId, started.capability)
  assert.equal(code.ok, true)
  assert.deepEqual(runtime.requestedNumbers, ['233501234567'], 'digits only, no +')

  const placeholderOwner = tenants.get(tenantId).owner_jid
  assert.ok(placeholderOwner.startsWith('pending_'), 'provisional placeholder while pairing')

  runtime.link('233501234567:7@s.whatsapp.net')

  const status = await service.getStatus(started.sessionId, started.capability)
  assert.equal(status.ok, true)
  assert.equal(status.status, 'connected')
  assert.equal(status.hasCode, false, 'the pairing code is discarded on success')
  assert.deepEqual(calls.markedConnected, [tenantId])
  assert.equal(service.pendingCount(), 0, 'a completed pairing leaves pending accounting')

  /* ownership is bound to the authenticated device JID, in canonical form */
  assert.deepEqual(calls.owned, [[tenantId, '233501234567@s.whatsapp.net']])
  assert.equal(tenants.get(tenantId).owner_jid, '233501234567@s.whatsapp.net')

  /* both lookups resolve to the same tenant */
  assert.equal(store.getTenantByOwner('233501234567@s.whatsapp.net')?.id, tenantId)
  assert.equal(store.getTenantByOwner('233501234567:7@s.whatsapp.net')?.id, tenantId)

  assert.ok(!tenants.get(tenantId).owner_jid.startsWith('pending_'), 'placeholder owner removed')
})

test('delayed identity verification activates the runtime before pairing completion', async () => {
  const { service, calls, runtimes, tenants } = setup()

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]
  const runtime = runtimes.get(tenantId)

  await service.requestCode(started.sessionId, started.capability)
  runtime.openUnregistered()

  const waiting = await service.getStatus(started.sessionId, started.capability)
  assert.equal(waiting.status, 'verifying')

  runtime.link('233501234567:7@s.whatsapp.net')
  runtime.status.status = 'verifying'

  const completed = await service.getStatus(started.sessionId, started.capability)

  assert.equal(completed.status, 'connected')
  assert.equal(runtime.getStatus().status, 'connected')
  assert.equal(tenants.get(tenantId).status, 'connected')
  assert.deepEqual(calls.markedConnected, [tenantId])
})

/* -------------------------------------------------------------------------- */
/* 10. Mismatched identity is refused and torn down                          */
/* -------------------------------------------------------------------------- */

test('a different linked account never becomes a connected tenant', async () => {
  const { service, calls, runtimes } = setup()

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('447700900123:3@s.whatsapp.net')

  const status = await service.getStatus(started.sessionId, started.capability)

  assert.equal(status.ok, false)
  assert.equal(status.status, 409)
  assert.equal(status.reason, 'identity_mismatch')

  assert.deepEqual(calls.markedConnected, [], 'must never be marked connected')
  assert.deepEqual(calls.stopped, [tenantId], 'runtime stopped')
  assert.deepEqual(calls.authDeleted, [`x-bot-${tenantId}`], 'auth session purged')
  assert.deepEqual(calls.deleted, [tenantId], 'never-linked tenant removed')
  assert.equal(service.pendingCount(), 0)
})

test('an unidentifiable link is held through the grace window, then fails', async () => {
  const { service, calls, runtimes, clock } = setup({ identityGraceMs: 30_000 })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)

  /* Registered, but only a LID identity is available: not a mismatch. */
  runtimes.get(tenantId).linkUnidentifiable()

  const held = await service.getStatus(started.sessionId, started.capability)
  assert.equal(held.ok, true, 'a delayed identity must not destroy the pairing')
  assert.equal(held.status, 'verifying')
  assert.deepEqual(calls.stopped, [], 'runtime is left alone during the grace window')
  assert.deepEqual(calls.markedConnected, [], 'never marked connected on an unproven identity')

  /* Inside the window it still waits. */
  clock.value += 20_000
  assert.equal((await service.getStatus(started.sessionId, started.capability)).status, 'verifying')

  /* Past the window the unresolved identity fails the session. */
  clock.value += 20_000
  const failed = await service.getStatus(started.sessionId, started.capability)

  assert.equal(failed.ok, false)
  assert.equal(failed.status, 409)
  assert.equal(failed.reason, 'failed')
  assert.deepEqual(calls.markedConnected, [])
  assert.deepEqual(calls.deleted, [tenantId], 'unresolved identity is cleaned up')
  assert.equal(service.pendingCount(), 0)
})

test('a pre-seeded identity alone never proves the link', async () => {
  const { service, calls, runtimes } = setup()

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  /* requestPairingCode() writes creds.me with the requested number. */
  await service.requestCode(started.sessionId, started.capability)
  const runtime = runtimes.get(tenantId)
  runtime.sock.user = { id: '233501234567@s.whatsapp.net' }
  runtime.openUnregistered()

  /* Credentials are not registered: the identity is unproven. */
  const status = await service.getStatus(started.sessionId, started.capability)

  assert.equal(status.status, 'verifying')
  assert.equal(status.hasCode, true)
  assert.deepEqual(calls.markedConnected, [], 'pre-seeded creds can never connect a tenant')
  assert.deepEqual(calls.owned, [], 'ownership is never assigned from a pre-seeded identity')
  assert.equal(service.pendingCount(), 1, 'the pairing is still usable')
})

test('a mismatched identity fails immediately without a grace window', async () => {
  const { service, calls, runtimes } = setup({ identityGraceMs: 60_000 })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('447700900123:3@s.whatsapp.net')

  const status = await service.getStatus(started.sessionId, started.capability)

  assert.equal(status.status, 409, 'a confirmed mismatch is terminal on the first check')
  assert.equal(status.reason, 'identity_mismatch')
  assert.deepEqual(calls.deleted, [tenantId])
})


/* -------------------------------------------------------------------------- */
/* 11 + 12 + 13. Expiry, cancellation, scoped auth cleanup                   */
/* -------------------------------------------------------------------------- */

test('an expired session is cleaned up and cannot be used', async () => {
  const { service, calls, clock } = setup({ ttlMs: 60_000 })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  clock.value += 61_000
  await service.sweep()

  assert.deepEqual(calls.stopped, [tenantId])
  assert.deepEqual(calls.authDeleted, [`x-bot-${tenantId}`])
  assert.deepEqual(calls.deleted, [tenantId])
  assert.equal(service.pendingCount(), 0)

  const after = await service.getStatus(started.sessionId, started.capability)
  assert.equal(after.ok, false)
  assert.equal(after.reason, 'expired')
})

test('a verified pairing never expires with its pairing timer', async () => {
  const { service, calls, runtimes, tenants, authRows, clock } = setup({ ttlMs: 25 })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567@s.whatsapp.net')

  assert.equal((await service.getStatus(started.sessionId, started.capability)).status, 'connected')

  /* Move past the original TTL so a surviving timer would fire, then wait. */
  clock.value += 1_000
  await new Promise((resolve) => { setTimeout(resolve, 120) })

  assert.deepEqual(calls.stopped, [], 'the connected runtime is never stopped')
  assert.deepEqual(calls.markedConnected, [tenantId])
  assert.deepEqual(calls.deleted, [], 'the tenant is never deleted')
  assert.deepEqual(calls.authDeleted, [], 'authentication is never purged')
  assert.ok(authRows.has(`x-bot-${tenantId}`), 'PostgreSQL auth rows stay intact')
  assert.ok(runtimes.has(tenantId), 'the runtime stays online')
  assert.equal(tenants.get(tenantId).status, 'connected')

  /* A sweep (the same path the timer takes) is equally harmless. */
  await service.sweep()
  assert.deepEqual(calls.deleted, [])
  assert.deepEqual(calls.stopped, [])

  /* The client still sees a connected tenant after the TTL. */
  const after = await service.getStatus(started.sessionId, started.capability)
  assert.equal(after.ok, true)
  assert.equal(after.status, 'connected')
  assert.equal(after.completed, true)
})

test('a completed pairing cannot be cancelled or re-driven', async () => {
  const { service, calls, runtimes } = setup()

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567@s.whatsapp.net')
  await service.getStatus(started.sessionId, started.capability)

  const cancel = await service.cancel(started.sessionId, started.capability)
  assert.equal(cancel.status, 409, 'a live tenant can never be torn down by cancel')
  assert.deepEqual(calls.stopped, [])
  assert.deepEqual(calls.deleted, [])

  const again = await service.requestCode(started.sessionId, started.capability)
  assert.equal(again.status, 409)
})

test('a completed pairing survives restart recovery', async () => {
  const { service, calls, runtimes, tenants } = setup({ ttlMs: 60_000 })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567@s.whatsapp.net')
  await service.getStatus(started.sessionId, started.capability)

  const result = await service.recoverPending()

  assert.equal(result.cleaned, 0)
  assert.ok(tenants.has(tenantId), 'paired tenant is kept across restarts')
  assert.equal(tenants.get(tenantId).owner_jid, '233501234567@s.whatsapp.net')
})

test('explicit cancellation tears the session down and is not reusable', async () => {
  const { service, calls } = setup()

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  const cancelled = await service.cancel(started.sessionId, started.capability)
  assert.equal(cancelled.ok, true)
  assert.deepEqual(calls.stopped, [tenantId])
  assert.deepEqual(calls.authDeleted, [`x-bot-${tenantId}`])
  assert.equal(service.pendingCount(), 0)

  assert.equal((await service.requestCode(started.sessionId, started.capability)).status, 409)
})

test('auth cleanup is scoped to the exact tenant session', async () => {
  const { service, calls } = setup()

  const first = await service.start({ phone: '+233501234567' })
  const second = await service.start({ phone: '+233551112223' })

  await service.cancel(first.sessionId, first.capability)

  const firstTenant = calls.created[0]
  assert.deepEqual(calls.authDeleted, [`x-bot-${firstTenant}`])
  assert.ok(!calls.authDeleted.some((key) => key.includes(calls.created[1])))
  assert.ok(!calls.authDeleted.some((key) => key.endsWith('default')))

  /* the unrelated session is untouched */
  assert.equal((await service.getStatus(second.sessionId, second.capability)).ok, true)
})

test('cleanup is retry-safe and survives partial failures', async () => {
  const { service, calls } = setup({ failAuthCleanup: true })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  const first = await service.cancel(started.sessionId, started.capability)
  assert.equal(first.ok, true)

  /* runtime stop and tenant removal still happened despite the auth failure */
  assert.deepEqual(calls.stopped, [tenantId])
  assert.deepEqual(calls.deleted, [tenantId])
  assert.equal(service.pendingCount(), 0)

  /* the first attempt was a successful cancel; a retry resolves the recorded
   * outcome instead of crashing or resurrecting the session */
  const retry = await service.cancel(started.sessionId, started.capability)
  assert.equal(retry.ok, false)
  assert.equal(retry.status, 409)
  assert.equal(retry.reason, 'cancelled')
})

test('cancellation reports when cleanup could not finish', async () => {
  const { service } = setup({ failAuthCleanup: true })

  const started = await service.start({ phone: PHONE })
  const result = await service.cancel(started.sessionId, started.capability)

  assert.equal(result.ok, true)
  assert.equal(result.cleanupComplete, false, 'partial failure must be surfaced')
})

/* -------------------------------------------------------------------------- */
/* 14 + 17. Restart recovery                                                 */
/* -------------------------------------------------------------------------- */

test('restart recovery only removes provably abandoned pairings', async () => {
  const { service, calls, tenants, authRows, clock } = setup({ ttlMs: 60_000 })

  const longAgo = new Date(clock.value - 3_600_000).toISOString()

  /* genuine abandoned pairing: placeholder owner, never registered */
  tenants.set('t_abandoned', {
    id: 't_abandoned', owner_jid: 'pending_abc@pair', status: 'pending', created_at: longAgo
  })

  /* placeholder owner but linked and online - must never be deleted */
  tenants.set('t_placeholder_connected', {
    id: 't_placeholder_connected', owner_jid: 'pending_def@pair', status: 'connected', created_at: longAgo
  })
  authRows.set('x-bot-t_placeholder_connected', { registered: true, me: { id: '233501234567@s.whatsapp.net' } })

  /* placeholder owner, offline, but credentials prove a completed link */
  tenants.set('t_placeholder_disconnected', {
    id: 't_placeholder_disconnected', owner_jid: 'pending_ghi@pair', status: 'disconnected', created_at: longAgo
  })
  authRows.set('x-bot-t_placeholder_disconnected', { registered: true, me: { id: '233551112223@s.whatsapp.net' } })

  /* pending status but a registered session: not abandoned */
  tenants.set('t_pending_registered', {
    id: 't_pending_registered', owner_jid: 'pending_jkl@pair', status: 'pending', created_at: longAgo
  })
  authRows.set('x-bot-t_pending_registered', { registered: true, me: { id: '233551113334@s.whatsapp.net' } })

  /* a pairing that started moments ago may still be in flight */
  tenants.set('t_fresh_pending', {
    id: 't_fresh_pending', owner_jid: 'pending_mno@pair', status: 'pending',
    created_at: new Date(clock.value - 1_000).toISOString()
  })

  /* real owner, never linked - still not ours to delete */
  tenants.set('t_real_owner_pending', {
    id: 't_real_owner_pending', owner_jid: '233551115556@s.whatsapp.net', status: 'pending', created_at: longAgo
  })

  const result = await service.recoverPending()

  assert.equal(result.ok, true)
  assert.equal(result.cleaned, 1, 'only the abandoned pairing is removed')
  assert.deepEqual(calls.deleted, ['t_abandoned'])
  assert.deepEqual(calls.authDeleted, ['x-bot-t_abandoned'])
  assert.deepEqual(calls.stopped, ['t_abandoned'])

  for (const id of [
    't_placeholder_connected',
    't_placeholder_disconnected',
    't_pending_registered',
    't_fresh_pending',
    't_real_owner_pending',
    'default'
  ]) {
    assert.ok(tenants.has(id), `${id} must survive recovery`)
  }

  /* repeated recovery is safe and does nothing the second time */
  const again = await service.recoverPending()
  assert.equal(again.cleaned, 0)
  assert.equal(again.failed, 0)
  assert.deepEqual(calls.deleted, ['t_abandoned'])
  assert.deepEqual(calls.stopped, ['t_abandoned'])
})

test('recovery keeps everything when credentials cannot be read', async () => {
  const { service, calls, tenants, clock } = setup({ ttlMs: 60_000, failCredsRead: true })

  tenants.set('t_unknown_state', {
    id: 't_unknown_state',
    owner_jid: 'pending_abc@pair',
    status: 'pending',
    created_at: new Date(clock.value - 3_600_000).toISOString()
  })

  const result = await service.recoverPending()

  assert.equal(result.cleaned, 0)
  assert.deepEqual(calls.deleted, [], 'unprovable state is never destructive')
  assert.ok(tenants.has('t_unknown_state'))
})

test('a successfully connected tenant is never deleted by cleanup', async () => {
  const { service, calls, runtimes } = setup()

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567@s.whatsapp.net')

  const status = await service.getStatus(started.sessionId, started.capability)
  assert.equal(status.status, 'connected')

  await service.recoverPending()
  assert.deepEqual(calls.deleted, [], 'connected tenant survives recovery')
})


/* -------------------------------------------------------------------------- */
/* 15. Rate limits                                                           */
/* -------------------------------------------------------------------------- */

test('pairing creation is rate limited per IP and per number', async () => {
  const { service } = setup({
    limits: {
      createPerIp: { limit: 3, windowMs: 60_000 },
      createPerPhone: { limit: 1, windowMs: 60_000 }
    }
  })

  assert.equal((await service.start({ phone: '+233501234567', clientIp: '198.51.100.7' })).ok, true)

  /* same number again -> per-phone bucket */
  const samePhone = await service.start({ phone: '+233501234567', clientIp: '198.51.100.7' })
  assert.equal(samePhone.ok, false)
  assert.equal(samePhone.status, 429)
  assert.ok(samePhone.retryAfter >= 1)

  /* different number, same IP -> still inside the per-IP allowance */
  assert.equal((await service.start({ phone: '+233551112223', clientIp: '198.51.100.7' })).ok, true)

  /* third attempt from that IP exhausts it */
  const third = await service.start({ phone: '+233551113334', clientIp: '198.51.100.7' })
  assert.equal(third.ok, false)
  assert.equal(third.status, 429)

  /* a different IP is unaffected by the first IP's bucket */
  assert.equal((await service.start({ phone: '+233551114445', clientIp: '198.51.100.8' })).ok, true)
})

test('repeated code requests and polling are rate limited', async () => {
  const { service } = setup({
    limits: {
      codePerSession: { limit: 2, windowMs: 60_000 },
      pollPerSession: { limit: 3, windowMs: 60_000 }
    }
  })

  const started = await service.start({ phone: PHONE })

  assert.equal((await service.requestCode(started.sessionId, started.capability)).ok, true)
  assert.equal((await service.requestCode(started.sessionId, started.capability)).ok, true)

  const limited = await service.requestCode(started.sessionId, started.capability)
  assert.equal(limited.status, 429)
  assert.ok(limited.retryAfter >= 1)

  for (let i = 0; i < 3; i += 1) {
    assert.equal((await service.getStatus(started.sessionId, started.capability)).ok, true)
  }

  assert.equal((await service.getStatus(started.sessionId, started.capability)).status, 429)
})

/* -------------------------------------------------------------------------- */
/* 16. Simultaneous sessions stay isolated                                   */
/* -------------------------------------------------------------------------- */

test('concurrent sessions do not share state', async () => {
  const { service, calls, runtimes } = setup()

  const [a, b, c] = await Promise.all([
    service.start({ phone: '+233501234567', clientIp: '198.51.100.1' }),
    service.start({ phone: '+233551112223', clientIp: '198.51.100.2' }),
    service.start({ phone: '+233551113334', clientIp: '198.51.100.3' })
  ])

  assert.equal(service.pendingCount(), 3)
  assert.equal(new Set([a.sessionId, b.sessionId, c.sessionId]).size, 3)
  assert.equal(new Set(calls.created).size, 3)

  /* b links successfully, a and c stay pending */
  await service.requestCode(b.sessionId, b.capability)
  runtimes.get(calls.created[1]).link('233551112223@s.whatsapp.net')

  const bStatus = await service.getStatus(b.sessionId, b.capability)
  assert.equal(bStatus.status, 'connected')
  assert.equal(service.pendingCount(), 2, 'the completed session leaves pending capacity')

  assert.equal((await service.getStatus(a.sessionId, a.capability)).status, 'starting')
  assert.equal((await service.getStatus(c.sessionId, c.capability)).status, 'starting')

  /* cancelling a does not touch b or c */
  await service.cancel(a.sessionId, a.capability)

  assert.equal(service.pendingCount(), 1)
  assert.equal((await service.getStatus(b.sessionId, b.capability)).status, 'connected')
  assert.equal((await service.getStatus(c.sessionId, c.capability)).ok, true)
})

/* -------------------------------------------------------------------------- */
/* Failure paths that must not strand resources                              */
/* -------------------------------------------------------------------------- */

test('a runtime start failure cleans up the tenant it just created', async () => {
  const { service, calls, tenants } = setup({ failStart: true })

  const result = await service.start({ phone: PHONE })

  assert.equal(result.ok, false)
  assert.equal(result.status, 503)

  const tenantId = calls.created[0]
  assert.deepEqual(calls.authDeleted, [`x-bot-${tenantId}`])
  assert.deepEqual(calls.deleted, [tenantId])
  assert.ok(!tenants.has(tenantId))
  assert.equal(service.pendingCount(), 0)
})

test('an unknown session id is not resolvable', async () => {
  const { service } = setup()

  assert.equal((await service.getStatus('deadbeef', 'anything')).status, 404)
  assert.equal((await service.cancel('deadbeef', 'anything')).status, 404)
  assert.equal((await service.requestCode('deadbeef', 'anything')).status, 404)
})

/* -------------------------------------------------------------------------- */
/* Ownership binding failures must never look like success                    */
/* -------------------------------------------------------------------------- */

test('an ownership write failure cannot produce a false success', async () => {
  const { service, calls, runtimes, tenants } = setup({ failOwnerBind: true })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567@s.whatsapp.net')

  const status = await service.getStatus(started.sessionId, started.capability)

  assert.equal(status.ok, false, 'ownership failure is a failure')
  assert.equal(status.status, 409)

  assert.deepEqual(calls.markedConnected, [], 'never reported as connected')
  assert.deepEqual(calls.deleted, [tenantId], 'ambiguous tenant removed')
  assert.ok(!tenants.has(tenantId))
  assert.deepEqual(calls.stopped, [tenantId], 'runtime stopped')
  assert.equal(service.pendingCount(), 0)
})

test('a number already owned elsewhere fails safely instead of overwriting', async () => {
  const { service, calls, runtimes, tenants } = setup()

  tenants.set('t_existing', {
    id: 't_existing', owner_jid: '233501234567@s.whatsapp.net', status: 'connected'
  })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567@s.whatsapp.net')

  const status = await service.getStatus(started.sessionId, started.capability)

  assert.equal(status.ok, false)
  assert.equal(status.status, 409)
  assert.equal(tenants.get('t_existing').owner_jid, '233501234567@s.whatsapp.net', 'existing owner untouched')
  assert.ok(!tenants.has(tenantId))
  assert.deepEqual(calls.markedConnected, [])
})

/* -------------------------------------------------------------------------- */
/* Credential write races                                                     */
/* -------------------------------------------------------------------------- */

test('a credential write that lands during cleanup is deleted again', async () => {
  const { service, calls, authRows, clock } = setup({ lateCredWriteMs: 30 })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]
  const sessionKey = `x-bot-${tenantId}`

  authRows.set(sessionKey, { registered: false, me: null })

  const result = await service.cancel(started.sessionId, started.capability)

  assert.equal(result.ok, true)
  assert.equal(result.cleanupComplete, true, 'cleanup reports a settled deletion')

  /* give any queued late write time to land, then confirm nothing survives */
  await new Promise((resolve) => { setTimeout(resolve, 60) })

  assert.equal(authRows.has(sessionKey), false, 'no orphaned auth rows are left behind')
  assert.ok(calls.authDeleted.length >= 2, 'the delete was retried after the late write')
  assert.ok(calls.authDeleted.every((key) => key === sessionKey), 'deletion stays scoped')
  assert.ok(!calls.authDeleted.some((key) => key.endsWith('default')))
  assert.ok(clock.value > 0)
})

test('concurrent cleanup calls only tear down once', async () => {
  const { service, calls } = setup()

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  const [first, second] = await Promise.all([
    service.cancel(started.sessionId, started.capability),
    service.cancel(started.sessionId, started.capability)
  ])

  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.deepEqual(calls.stopped, [tenantId], 'runtime stopped exactly once')
  assert.equal(service.pendingCount(), 0)
})

/* -------------------------------------------------------------------------- */
/* Aggregate limits                                                           */
/* -------------------------------------------------------------------------- */

test('a new session cannot reset the per-number code budget', async () => {
  const { service } = setup({
    limits: {
      codePerSession: { limit: 3, windowMs: 60_000 },
      codePerPhone: { limit: 2, windowMs: 60_000 }
    }
  })

  const first = await service.start({ phone: PHONE, clientIp: '203.0.113.1' })
  assert.equal((await service.requestCode(first.sessionId, first.capability)).ok, true)
  assert.equal((await service.requestCode(first.sessionId, first.capability)).ok, true)

  const exhausted = await service.requestCode(first.sessionId, first.capability)
  assert.equal(exhausted.status, 429)

  /* a brand new session for the same number shares the same budget */
  const second = await service.start({ phone: PHONE, clientIp: '203.0.113.2' })
  assert.equal(second.ok, true)

  const bypass = await service.requestCode(second.sessionId, second.capability)
  assert.equal(bypass.status, 429, 'session rotation does not reset the number budget')
  assert.ok(bypass.retryAfter >= 1)
})

test('a new session cannot reset the per-number poll budget', async () => {
  const { service } = setup({
    limits: {
      pollPerSession: { limit: 50, windowMs: 60_000 },
      pollPerPhone: { limit: 2, windowMs: 60_000 }
    }
  })

  const first = await service.start({ phone: PHONE, clientIp: '203.0.113.3' })
  assert.equal((await service.getStatus(first.sessionId, first.capability)).ok, true)
  assert.equal((await service.getStatus(first.sessionId, first.capability)).ok, true)
  assert.equal((await service.getStatus(first.sessionId, first.capability)).status, 429)

  const second = await service.start({ phone: PHONE, clientIp: '203.0.113.4' })
  assert.equal((await service.getStatus(second.sessionId, second.capability)).status, 429)
})

/* -------------------------------------------------------------------------- */
/* H1: completion vs cleanup lifecycle races                                  */
/* -------------------------------------------------------------------------- */

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

test('cancellation during a pending verification never lets completion win', async () => {
  const { service, calls, runtimes, authRows } = setup({ credsReadDelayMs: 60 })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567:7@s.whatsapp.net')

  /* verification pauses inside the PostgreSQL read */
  const pendingStatus = service.getStatus(started.sessionId, started.capability)

  await wait(5)

  const cancelled = await service.cancel(started.sessionId, started.capability)
  assert.equal(cancelled.ok, true)

  const late = await pendingStatus

  /* the late verdict may not resurrect the session */
  assert.notEqual(late.status, 'connected', 'a cancelled session cannot report connected')

  assert.deepEqual(calls.owned, [], 'ownership is never bound after cancellation')
  assert.deepEqual(calls.markedConnected, [], 'tenant is never marked connected')
  assert.deepEqual(calls.stopped, [tenantId], 'runtime stopped exactly once')
  assert.equal(authRows.has(`x-bot-${tenantId}`), false, 'credentials purged only for the cancelled session')
  assert.equal(service.pendingCount(), 0)

  const after = await service.getStatus(started.sessionId, started.capability)
  assert.equal(after.ok, false)
  assert.equal(after.reason, 'cancelled')
})

test('expiry that wins during verification blocks completion', async () => {
  const { service, calls, runtimes, clock } = setup({ ttlMs: 60_000, credsReadDelayMs: 60 })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567@s.whatsapp.net')

  const pendingStatus = service.getStatus(started.sessionId, started.capability)

  await wait(5)

  clock.value += 61_000
  await service.sweep()

  await pendingStatus

  assert.deepEqual(calls.owned, [], 'expired session cannot bind ownership')
  assert.deepEqual(calls.markedConnected, [])
  assert.deepEqual(calls.deleted, [tenantId], 'never-linked tenant removed')
  assert.equal(service.pendingCount(), 0)

  const after = await service.getStatus(started.sessionId, started.capability)
  assert.equal(after.reason, 'expired')
})

test('completion wins and later cancellation cannot tear the tenant down', async () => {
  const { service, calls, runtimes, tenants, authRows } = setup()

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567@s.whatsapp.net')

  const completed = await service.getStatus(started.sessionId, started.capability)
  assert.equal(completed.status, 'connected')

  /* a cancellation that arrives after completion must lose */
  const cancelled = await service.cancel(started.sessionId, started.capability)
  assert.equal(cancelled.status, 409)

  assert.deepEqual(calls.stopped, [], 'the connected runtime is never stopped')
  assert.deepEqual(calls.deleted, [], 'the tenant is never deleted')
  assert.deepEqual(calls.authDeleted, [], 'credentials are never purged')
  assert.ok(authRows.has(`x-bot-${tenantId}`))
  assert.equal(tenants.get(tenantId).status, 'connected')
  assert.equal(tenants.get(tenantId).owner_jid, '233501234567@s.whatsapp.net')

  /* the outcome is still a completion, not a cancellation */
  const after = await service.getStatus(started.sessionId, started.capability)
  assert.equal(after.ok, true)
  assert.equal(after.status, 'connected')
  assert.equal(after.completed, true)
})

test('two simultaneous completion attempts own the tenant exactly once', async () => {
  const { service, calls, runtimes } = setup()

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567@s.whatsapp.net')

  const [first, second] = await Promise.all([
    service.getStatus(started.sessionId, started.capability),
    service.getStatus(started.sessionId, started.capability)
  ])

  assert.equal(first.status, 'connected')
  assert.equal(second.status, 'connected')
  assert.equal(first.ok && second.ok, true)

  assert.equal(calls.owned.length, 1, 'ownership is bound once')
  assert.deepEqual(calls.owned, [[tenantId, '233501234567@s.whatsapp.net']])
  assert.equal(calls.markedConnected.length, 1, 'marked connected once')
  assert.equal(service.pendingCount(), 0)
})

test('two simultaneous cleanup attempts tear down exactly once and agree', async () => {
  const { service, calls } = setup()

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  const [first, second] = await Promise.all([
    service.cancel(started.sessionId, started.capability),
    service.cancel(started.sessionId, started.capability)
  ])

  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(first.cleanupComplete, true)
  assert.equal(second.cleanupComplete, true, 'concurrent callers get the same result')

  assert.deepEqual(calls.stopped, [tenantId], 'runtime stopped exactly once')
  assert.deepEqual(calls.deleted, [tenantId], 'tenant deleted exactly once')
  assert.equal(calls.authDeleted.length, 1, 'auth purged exactly once')
  assert.equal(service.pendingCount(), 0)
})

test('a completed outcome is never downgraded by later lifecycle events', async () => {
  const { service, calls, runtimes, clock } = setup({ ttlMs: 60_000 })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567@s.whatsapp.net')
  await service.getStatus(started.sessionId, started.capability)

  /* a late runtime rejection must not reach a completed tenant */
  runtimes.get(tenantId).markVerificationFailed('identity_mismatch')
  runtimes.get(tenantId).markTerminal('logged_out')

  /* nor may expiry or recovery */
  clock.value += 30_000
  await service.sweep()
  await service.recoverPending()

  assert.deepEqual(calls.stopped, [])
  assert.deepEqual(calls.deleted, [])
  assert.deepEqual(calls.authDeleted, [])

  const after = await service.getStatus(started.sessionId, started.capability)
  assert.equal(after.ok, true)
  assert.equal(after.status, 'connected', 'the completion is still a completion')
  assert.equal(after.completed, true)
})

/* -------------------------------------------------------------------------- */
/* M1: trustworthy post-pairing identity evidence                             */
/* -------------------------------------------------------------------------- */

test('pair-success evidence links the tenant even when registration is delayed', async () => {
  const { service, calls, runtimes, tenants } = setup()

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)

  /* configureSuccessfulPairing() ran; link_code_companion_reg has not landed. */
  runtimes.get(tenantId).linkPairSuccess('233501234567:7@s.whatsapp.net')

  const status = await service.getStatus(started.sessionId, started.capability)

  assert.equal(status.ok, true)
  assert.equal(status.status, 'connected')
  assert.equal(tenants.get(tenantId).owner_jid, '233501234567@s.whatsapp.net')
  assert.deepEqual(calls.markedConnected, [tenantId])
})

test('a LID-only pair-success identity is never accepted', async () => {
  const { service, calls, runtimes, clock } = setup({ identityGraceMs: 30_000 })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)

  const runtime = runtimes.get(tenantId)
  runtime.linkPairSuccess('99887766554433@lid')

  const held = await service.getStatus(started.sessionId, started.capability)
  assert.equal(held.ok, true)
  assert.equal(held.status, 'verifying')

  clock.value += 31_000
  const failed = await service.getStatus(started.sessionId, started.capability)

  assert.equal(failed.status, 409)
  assert.deepEqual(calls.markedConnected, [])
  assert.deepEqual(calls.deleted, [tenantId])
})

test('a credential read failure stays pending instead of verifying', async () => {
  const { service, calls, runtimes } = setup({ failCredsRead: true })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)

  /* socket open, identity unreadable because the store is down */
  runtimes.get(tenantId).openUnregistered()

  const status = await service.getStatus(started.sessionId, started.capability)

  assert.equal(status.ok, true)
  assert.equal(status.status, 'verifying', 'an unreadable store is temporary, never success')
  assert.deepEqual(calls.owned, [])
  assert.deepEqual(calls.markedConnected, [])
})

/* -------------------------------------------------------------------------- */
/* M4: owner JID canonicalisation                                             */
/* -------------------------------------------------------------------------- */

test('canonical JID form strips device and agent suffixes', () => {
  assert.equal(canonicalizePhoneJid('233501234567@s.whatsapp.net'), '233501234567@s.whatsapp.net')
  assert.equal(canonicalizePhoneJid('233501234567:7@s.whatsapp.net'), '233501234567@s.whatsapp.net')
  assert.equal(canonicalizePhoneJid('233501234567:0@s.whatsapp.net'), '233501234567@s.whatsapp.net')
  assert.equal(canonicalizePhoneJid('233501234567_1:7@s.whatsapp.net'), '233501234567@s.whatsapp.net')
  assert.equal(canonicalizePhoneJid('  233501234567:12@s.whatsapp.net  '), '233501234567@s.whatsapp.net')
})

test('canonical JID form rejects non-phone identities', () => {
  for (const value of [
    '',
    null,
    'admin@s.whatsapp.net',
    '99887766554433@lid',
    '120363000000000000@g.us',
    'pending_233501234567_ab12@pair',
    'not-a-jid',
    '12345@s.whatsapp.net',
    '233501234567@s.whatsapp.net.extra'
  ]) {
    assert.equal(canonicalizePhoneJid(value), null, `expected null for ${JSON.stringify(value)}`)
  }
})

test('owner lookup resolves suffixed and bare forms consistently', async () => {
  const { service, calls, runtimes, store } = setup()

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567:7@s.whatsapp.net')
  await service.getStatus(started.sessionId, started.capability)

  for (const probe of [
    '233501234567@s.whatsapp.net',
    '233501234567:7@s.whatsapp.net',
    '233501234567:0@s.whatsapp.net',
    '233501234567_1:7@s.whatsapp.net'
  ]) {
    assert.equal(store.getTenantByOwner(probe)?.id, tenantId, `lookup for ${probe}`)
  }

  assert.equal(store.getTenantByOwner('233500000000@s.whatsapp.net'), null)
  /* the admin sentinel is matched verbatim, never canonicalised */
  assert.equal(store.getTenantByOwner('admin@s.whatsapp.net')?.id, 'default')
})

test('an existing owner conflict survives a device-suffixed pairing attempt', async () => {
  const { service, calls, runtimes, tenants } = setup()

  tenants.set('t_existing', {
    id: 't_existing', owner_jid: '233501234567@s.whatsapp.net', status: 'connected'
  })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567:3@s.whatsapp.net')

  const status = await service.getStatus(started.sessionId, started.capability)

  assert.equal(status.ok, false)
  assert.equal(status.status, 409)
  assert.equal(tenants.get('t_existing').owner_jid, '233501234567@s.whatsapp.net', 'existing owner untouched')
  assert.ok(!tenants.has(tenantId))
  assert.deepEqual(calls.markedConnected, [])
})

/* -------------------------------------------------------------------------- */
/* M2: recovery of interrupted ownership binding                              */
/* -------------------------------------------------------------------------- */

function pendingFixture(clock, { id, phoneDigits, registered = true, meId = null }) {
  /* session ids are hex in production (randomBytes(16).toString('hex')) */
  const sessionId = Buffer.from(id).toString('hex')

  return {
    id,
    owner_jid: phoneDigits
      ? pairingPlaceholderOwner(sessionId, phoneDigits)
      : pairingPlaceholderOwner(sessionId),
    status: 'pending',
    created_at: new Date(clock.value - 3_600_000).toISOString(),
    sessionKey: `x-bot-${id}`,
    creds: {
      registered,
      me: meId ? { id: meId } : null
    }
  }
}

test('recovery adopts a linked tenant whose ownership binding was interrupted', async () => {
  const { service, calls, tenants, authRows, clock } = setup({ ttlMs: 60_000 })
  const fixture = pendingFixture(clock, { id: 't_stuck', phoneDigits: '233501234567' })

  tenants.set(fixture.id, {
    id: fixture.id, owner_jid: fixture.owner_jid, status: 'pending', created_at: fixture.created_at
  })
  authRows.set(fixture.sessionKey, {
    registered: true, me: { id: '233501234567:7@s.whatsapp.net' }
  })

  const result = await service.recoverPending()

  assert.equal(result.adopted, 1)
  assert.equal(result.cleaned, 0)

  const tenant = tenants.get(fixture.id)
  assert.ok(tenant, 'the tenant is preserved')
  assert.equal(tenant.owner_jid, '233501234567@s.whatsapp.net', 'ownership bound in canonical form')
  assert.equal(tenant.status, 'connected', 'marked connected only after ownership verified')
  assert.ok(authRows.has(fixture.sessionKey), 'credentials preserved')
  assert.deepEqual(calls.deleted, [])
  assert.deepEqual(calls.authDeleted, [])
})

test('recovery does not adopt a mismatched identity', async () => {
  const { service, calls, tenants, authRows, clock } = setup({ ttlMs: 60_000 })
  const fixture = pendingFixture(clock, { id: 't_mismatch', phoneDigits: '233501234567' })

  tenants.set(fixture.id, {
    id: fixture.id, owner_jid: fixture.owner_jid, status: 'pending', created_at: fixture.created_at
  })
  authRows.set(fixture.sessionKey, {
    registered: true, me: { id: '447700900123@s.whatsapp.net' }
  })

  const result = await service.recoverPending()

  assert.equal(result.adopted, 0)
  assert.equal(result.kept, 1)
  assert.equal(tenants.get(fixture.id).owner_jid, fixture.owner_jid, 'placeholder left untouched')
  assert.equal(tenants.get(fixture.id).status, 'pending')
  assert.ok(authRows.has(fixture.sessionKey))
  assert.deepEqual(calls.owned, [])
})

test('recovery does not adopt a pre-seeded identity', async () => {
  const { service, calls, tenants, authRows, clock } = setup({ ttlMs: 60_000 })
  const fixture = pendingFixture(clock, { id: 't_seeded', phoneDigits: '233501234567' })

  tenants.set(fixture.id, {
    id: fixture.id, owner_jid: fixture.owner_jid, status: 'pending', created_at: fixture.created_at
  })

  /* exactly what requestPairingCode() persists: me.id, registered false */
  authRows.set(fixture.sessionKey, {
    registered: false, me: { id: '233501234567@s.whatsapp.net' }
  })

  const result = await service.recoverPending()

  assert.equal(result.adopted, 0)
  assert.deepEqual(calls.owned, [], 'a seeded identity never becomes an owner')
  assert.deepEqual(calls.markedConnected, [])
})

test('recovery does not adopt a tenant with no credentials', async () => {
  const { service, calls, tenants, clock } = setup({ ttlMs: 60_000 })
  const fixture = pendingFixture(clock, { id: 't_nocreds', phoneDigits: '233501234567' })

  tenants.set(fixture.id, {
    id: fixture.id, owner_jid: fixture.owner_jid, status: 'pending', created_at: fixture.created_at
  })

  const result = await service.recoverPending()

  assert.equal(result.adopted, 0)
  assert.deepEqual(calls.owned, [])
  assert.deepEqual(calls.markedConnected, [])
})

test('recovery never overwrites ownership that belongs to another tenant', async () => {
  const { service, calls, tenants, authRows, clock } = setup({ ttlMs: 60_000 })
  const fixture = pendingFixture(clock, { id: 't_conflict', phoneDigits: '233501234567' })

  tenants.set('t_existing', {
    id: 't_existing', owner_jid: '233501234567@s.whatsapp.net', status: 'connected'
  })
  tenants.set(fixture.id, {
    id: fixture.id, owner_jid: fixture.owner_jid, status: 'pending', created_at: fixture.created_at
  })
  authRows.set(fixture.sessionKey, {
    registered: true, me: { id: '233501234567:7@s.whatsapp.net' }
  })

  const result = await service.recoverPending()

  assert.equal(result.adopted, 0)
  assert.equal(tenants.get('t_existing').owner_jid, '233501234567@s.whatsapp.net', 'existing owner untouched')
  assert.equal(tenants.get(fixture.id).status, 'pending')
  assert.ok(authRows.has(fixture.sessionKey), 'credentials preserved')
})

test('recovery preserves the tenant when PostgreSQL is unavailable', async () => {
  const { service, calls, tenants, clock } = setup({ ttlMs: 60_000, failCredsRead: true })
  const fixture = pendingFixture(clock, { id: 't_pgdown', phoneDigits: '233501234567' })

  tenants.set(fixture.id, {
    id: fixture.id, owner_jid: fixture.owner_jid, status: 'pending', created_at: fixture.created_at
  })

  const result = await service.recoverPending()

  assert.equal(result.adopted, 0)
  assert.equal(result.cleaned, 0)
  assert.ok(tenants.has(fixture.id), 'unprovable state is never destructive')
  assert.deepEqual(calls.owned, [])
})

test('repeated recovery is idempotent', async () => {
  const { service, calls, tenants, authRows, clock } = setup({ ttlMs: 60_000 })
  const fixture = pendingFixture(clock, { id: 't_repeat', phoneDigits: '233501234567' })

  tenants.set(fixture.id, {
    id: fixture.id, owner_jid: fixture.owner_jid, status: 'pending', created_at: fixture.created_at
  })
  authRows.set(fixture.sessionKey, {
    registered: true, me: { id: '233501234567@s.whatsapp.net' }
  })

  const first = await service.recoverPending()
  const second = await service.recoverPending()

  assert.equal(first.adopted, 1)
  assert.equal(second.adopted, 0, 'ownership is not re-bound')
  assert.equal(second.cleaned, 0)
  assert.equal(calls.owned.length, 1, 'no duplicate ownership writes')
  assert.ok(tenants.has(fixture.id))
  assert.equal(tenants.get(fixture.id).owner_jid, '233501234567@s.whatsapp.net')
  assert.deepEqual(calls.deleted, [])
})

/* -------------------------------------------------------------------------- */
/* M5: terminal identity outcomes from the runtime guard                      */
/* -------------------------------------------------------------------------- */

test('a confirmed mismatch from the runtime guard cleans up immediately', async () => {
  const { service, calls, runtimes, authRows } = setup({ identityGraceMs: 60_000 })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]
  const runtime = runtimes.get(tenantId)

  await service.requestCode(started.sessionId, started.capability)

  /* the guard rejected the linked identity inside whatsapp.mjs */
  runtime.markVerificationFailed('identity_mismatch')

  const status = await service.getStatus(started.sessionId, started.capability)

  assert.equal(status.ok, false)
  assert.equal(status.status, 409)
  assert.equal(status.reason, 'identity_mismatch')

  assert.deepEqual(calls.markedConnected, [])
  assert.deepEqual(calls.stopped, [tenantId], 'runtime stopped immediately, no grace wait')
  assert.deepEqual(calls.authDeleted, [`x-bot-${tenantId}`])
  assert.deepEqual(calls.deleted, [tenantId])
  assert.equal(authRows.has(`x-bot-${tenantId}`), false)
  assert.equal(service.pendingCount(), 0)
})

test('a terminal connection error cleans up with a failed outcome', async () => {
  const { service, calls, runtimes } = setup()

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).markTerminal('logged_out')

  const status = await service.getStatus(started.sessionId, started.capability)

  assert.equal(status.ok, false)
  assert.equal(status.status, 409)
  assert.equal(status.reason, 'failed')
  assert.deepEqual(calls.stopped, [tenantId])
  assert.deepEqual(calls.deleted, [tenantId])
  assert.deepEqual(calls.authDeleted, [`x-bot-${tenantId}`])
})

test('a reconnectable connection state does not trigger cleanup', async () => {
  const { service, calls, runtimes } = setup()

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)

  /* what a transient socket close looks like while Baileys reconnects */
  runtimes.get(tenantId).fail('connection closed')

  const status = await service.getStatus(started.sessionId, started.capability)

  assert.equal(status.ok, true)
  assert.deepEqual(calls.stopped, [], 'a reconnectable state is not terminal')
  assert.deepEqual(calls.deleted, [])
  assert.equal(service.pendingCount(), 1, 'the session is still usable')
})

test('a cancel racing a completion always leaves a consistent outcome', async () => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { service, calls, runtimes, tenants, authRows } = setup()
    const started = await service.start({ phone: PHONE })
    const tenantId = calls.created[0]

    await service.requestCode(started.sessionId, started.capability)
    runtimes.get(tenantId).link('233501234567@s.whatsapp.net')

    const [statusResult, cancelResult] = await Promise.all([
      service.getStatus(started.sessionId, started.capability),
      service.cancel(started.sessionId, started.capability)
    ])

    const finalStatus = await service.getStatus(started.sessionId, started.capability)
    const connected = finalStatus.ok === true && finalStatus.status === 'connected'

    if (connected) {
      /* completion won: nothing may have been torn down */
      assert.equal(statusResult.status, 'connected')
      assert.equal(cancelResult.status, 409, 'a lost cancel must not claim success')
      assert.deepEqual(calls.deleted, [])
      assert.deepEqual(calls.authDeleted, [])
      assert.ok(authRows.has(`x-bot-${tenantId}`))
      assert.equal(tenants.get(tenantId).status, 'connected')
      assert.equal(tenants.get(tenantId).owner_jid, '233501234567@s.whatsapp.net')
    } else {
      /* cancellation won: nothing may have been linked */
      assert.deepEqual(calls.owned, [])
      assert.deepEqual(calls.markedConnected, [])
      assert.equal(service.pendingCount(), 0)
    }
  }
})

/* -------------------------------------------------------------------------- */
/* H1: pairing completion must be durable                                     */
/* -------------------------------------------------------------------------- */

test('a durable pairing persists the connected status once', async () => {
  const { service, calls, runtimes, tenants } = setup()

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567@s.whatsapp.net')

  const status = await service.getStatus(started.sessionId, started.capability)

  assert.equal(status.status, 'connected')
  assert.equal(status.completed, true)
  assert.equal(calls.markedConnected.length, 1, 'persisted exactly once')
  assert.equal(tenants.get(tenantId).status, 'connected')
  assert.equal(service.pendingCount(), 0)
})

test('a transient status write failure is retried and still completes', async () => {
  const { service, calls, runtimes, tenants } = setup({ failMarkConnectedTimes: 1 })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567@s.whatsapp.net')

  const status = await service.getStatus(started.sessionId, started.capability)

  assert.equal(status.ok, true)
  assert.equal(status.status, 'connected')
  assert.equal(status.completed, true)
  assert.equal(calls.markedConnected.length, 2, 'one failure, one successful retry')
  assert.equal(tenants.get(tenantId).status, 'connected')
})

test('a status write that never succeeds never completes the pairing', async () => {
  const { service, calls, runtimes, tenants, authRows } = setup({ failMarkConnected: true })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567@s.whatsapp.net')

  const status = await service.getStatus(started.sessionId, started.capability)

  /* the client is never told the pairing succeeded */
  assert.equal(status.ok, true)
  assert.notEqual(status.status, 'connected')
  assert.equal(status.completed, undefined)
  assert.equal(status.error, 'Pairing did not complete.')

  const retry = await service.getStatus(started.sessionId, started.capability)
  assert.notEqual(retry.completed, true)

  /* bounded retries, then the session stays pending so a later tick can retry */
  assert.equal(calls.markedConnected.length, 6, 'three bounded attempts per reconciliation')
  assert.equal(service.pendingCount(), 1, 'the session is not finalised')

  /* the tenant is preserved with its canonical owner so recovery can repair it */
  assert.equal(tenants.get(tenantId).owner_jid, '233501234567@s.whatsapp.net')
  assert.equal(tenants.get(tenantId).status, 'pending')
  assert.ok(authRows.has(`x-bot-${tenantId}`), 'credentials are never purged')
  assert.deepEqual(calls.deleted, [])
  assert.deepEqual(calls.stopped, [], 'the runtime is left running for the retry')
})

test('a pairing completes once the status store recovers', async () => {
  const { service, calls, runtimes, tenants } = setup({ failMarkConnectedTimes: 3 })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567@s.whatsapp.net')

  /* first completion exhausts its three attempts */
  const first = await service.getStatus(started.sessionId, started.capability)
  assert.notEqual(first.status, 'connected')
  assert.equal(calls.markedConnected.length, 3)

  /* the next reconciliation retries and succeeds */
  const second = await service.getStatus(started.sessionId, started.capability)
  assert.equal(second.status, 'connected')
  assert.equal(second.completed, true)
  assert.equal(calls.markedConnected.length, 4)
  assert.equal(tenants.get(tenantId).status, 'connected')
})

test('a completed pairing is never re-finalised or downgraded', async () => {
  const { service, calls, runtimes, tenants, authRows } = setup({ failMarkConnectedAfter: 1 })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567@s.whatsapp.net')
  await service.getStatus(started.sessionId, started.capability)

  /* every later status write from now on would fail */
  const after = await service.getStatus(started.sessionId, started.capability)
  assert.equal(after.ok, true)
  assert.equal(after.status, 'connected')
  assert.equal(after.completed, true)

  /* recovery must not re-finalise a completed tenant */
  const recovery = await service.recoverPending()
  assert.equal(recovery.adopted, 0)

  assert.equal(calls.markedConnected.length, 1, 'no second finalization')
  assert.equal(tenants.get(tenantId).status, 'connected')
  assert.ok(authRows.has(`x-bot-${tenantId}`))
  assert.deepEqual(calls.deleted, [])
})

test('a runtime that marks the tenant connected first cannot break completion', async () => {
  const { service, calls, runtimes, tenants, authRows, store } = setup()

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567:7@s.whatsapp.net')

  /*
   * whatsapp.mjs marks the tenant connected and adopts the owner inside the
   * connection handler, before the pairing service reconciles.
   */
  store.markTenantConnected(tenantId)
  store.setTenantOwner(tenantId, '233501234567:7@s.whatsapp.net')

  const status = await service.getStatus(started.sessionId, started.capability)

  assert.equal(status.ok, true)
  assert.equal(status.status, 'connected')
  assert.equal(status.completed, true)
  assert.equal(tenants.get(tenantId).status, 'connected')
  assert.equal(tenants.get(tenantId).owner_jid, '233501234567@s.whatsapp.net')
  assert.ok(authRows.has(`x-bot-${tenantId}`), 'credentials survive the ordering')
  assert.equal(service.pendingCount(), 0)
})

/* -------------------------------------------------------------------------- */
/* H2 + M1: self-healing recovery                                            */
/* -------------------------------------------------------------------------- */

function seedPending(clock, tenants, authRows, { id, ownerJid, meId, registered = true }) {
  const sessionKey = `x-bot-${id}`

  tenants.set(id, {
    id,
    owner_jid: ownerJid,
    status: 'pending',
    created_at: new Date(clock.value - 3_600_000).toISOString()
  })

  if (meId !== null) {
    authRows.set(sessionKey, { registered, me: meId ? { id: meId } : null })
  }

  return sessionKey
}

test('delayed recovery starts the runtime it adopts', async () => {
  const { service, calls, tenants, authRows, runtimes, clock } = setup({ ttlMs: 60_000 })
  const id = 't_adopt_start'

  seedPending(clock, tenants, authRows, {
    id,
    ownerJid: pairingPlaceholderOwner('ab12cd34', '233501234567'),
    meId: '233501234567:7@s.whatsapp.net'
  })

  const result = await service.recoverPending()

  assert.equal(result.adopted, 1)
  assert.equal(result.failed, 0)
  assert.deepEqual(calls.started, [id], 'the runtime is started in the same pass')
  assert.equal(runtimes.has(id), true)
  assert.equal(tenants.get(id).status, 'connected')
  assert.equal(tenants.get(id).owner_jid, '233501234567@s.whatsapp.net')
  assert.ok(authRows.has(`x-bot-${id}`), 'credentials are preserved')
})

test('recovery reports failure when the runtime cannot start', async () => {
  const { service, calls, tenants, authRows, runtimes, clock } = setup({ ttlMs: 60_000, failStart: true })
  const id = 't_adopt_startfail'

  seedPending(clock, tenants, authRows, {
    id,
    ownerJid: pairingPlaceholderOwner('ab12cd34', '233501234567'),
    meId: '233501234567@s.whatsapp.net'
  })

  const result = await service.recoverPending()

  assert.equal(result.adopted, 0, 'startup failure is not a successful recovery')
  assert.equal(result.failed, 1)
  assert.deepEqual(calls.started, [id], 'startup was attempted')
  assert.equal(runtimes.has(id), false)
})

test('recovery never starts an already tracked runtime twice', async () => {
  const { service, calls, tenants, authRows, runtimes, clock } = setup({ ttlMs: 60_000 })
  const id = 't_adopt_tracked'

  seedPending(clock, tenants, authRows, {
    id,
    ownerJid: pairingPlaceholderOwner('ab12cd34', '233501234567'),
    meId: '233501234567@s.whatsapp.net'
  })

  /* a runtime is already live for this tenant */
  runtimes.set(id, { getStatus: () => ({ status: 'connected' }) })

  const result = await service.recoverPending()

  assert.equal(result.adopted, 0)
  assert.deepEqual(calls.started, [], 'no duplicate runtime is created')
})

test('recovery stays idempotent across repeated passes', async () => {
  const { service, calls, tenants, authRows, runtimes, clock } = setup({ ttlMs: 60_000 })
  const id = 't_adopt_repeat'

  seedPending(clock, tenants, authRows, {
    id,
    ownerJid: pairingPlaceholderOwner('ab12cd34', '233501234567'),
    meId: '233501234567@s.whatsapp.net'
  })

  const first = await service.recoverPending()
  const second = await service.recoverPending()

  assert.equal(first.adopted, 1)
  assert.equal(second.adopted, 0)
  assert.equal(second.failed, 0)
  assert.deepEqual(calls.started, [id], 'started exactly once')
  assert.equal(runtimes.has(id), true)
  assert.ok(tenants.has(id))
  assert.deepEqual(calls.deleted, [])
})

/* -------------------------------------------------------------------------- */
/* M1: repair tenants whose ownership was bound but never finalized           */
/* -------------------------------------------------------------------------- */

test('recovery repairs a tenant whose ownership was bound but not finalized', async () => {
  const { service, calls, tenants, authRows, runtimes, clock } = setup({ ttlMs: 60_000 })
  const id = 't_heal_owner'

  seedPending(clock, tenants, authRows, {
    id,
    ownerJid: '233501234567@s.whatsapp.net',
    meId: '233501234567:7@s.whatsapp.net'
  })

  const result = await service.recoverPending()

  assert.equal(result.adopted, 1)
  assert.equal(tenants.get(id).status, 'connected')
  assert.equal(tenants.get(id).owner_jid, '233501234567@s.whatsapp.net', 'owner is revalidated, not rewritten')
  assert.deepEqual(calls.started, [id])
  assert.equal(runtimes.has(id), true)
  assert.ok(authRows.has(`x-bot-${id}`))
})

test('a later recovery pass repairs a failed status write', async () => {
  const { service, calls, tenants, authRows, runtimes, clock } = setup({
    ttlMs: 60_000,
    failMarkConnectedTimes: 3
  })
  const id = 't_heal_retry'

  seedPending(clock, tenants, authRows, {
    id,
    ownerJid: '233501234567@s.whatsapp.net',
    meId: '233501234567@s.whatsapp.net'
  })

  const first = await service.recoverPending()
  assert.equal(first.adopted, 0, 'a failed status write is not success')
  assert.equal(first.failed, 1)
  assert.equal(tenants.get(id).status, 'pending')
  assert.deepEqual(calls.started, [], 'no runtime is started for an unfinalized tenant')

  const second = await service.recoverPending()
  assert.equal(second.adopted, 1)
  assert.equal(tenants.get(id).status, 'connected')
  assert.deepEqual(calls.started, [id])
  assert.equal(runtimes.has(id), true)
})

test('recovery does not repair a tenant whose owner contradicts the credentials', async () => {
  const { service, calls, tenants, authRows, runtimes, clock } = setup({ ttlMs: 60_000 })
  const id = 't_heal_mismatch'

  seedPending(clock, tenants, authRows, {
    id,
    ownerJid: '233501234567@s.whatsapp.net',
    meId: '447700900123@s.whatsapp.net'
  })

  const result = await service.recoverPending()

  assert.equal(result.adopted, 0)
  assert.equal(result.kept, 1)
  assert.equal(tenants.get(id).status, 'pending')
  assert.equal(tenants.get(id).owner_jid, '233501234567@s.whatsapp.net', 'the owner is never rewritten')
  assert.deepEqual(calls.started, [])
  assert.deepEqual(calls.owned, [])
})

test('recovery never repairs a tenant whose number another tenant already owns', async () => {
  const { service, calls, tenants, authRows, runtimes, clock } = setup({ ttlMs: 60_000 })

  /* legacy suffixed owner inserted first, so lookups resolve to it */
  tenants.set('t_other', {
    id: 't_other',
    owner_jid: '233501234567:7@s.whatsapp.net',
    status: 'connected',
    created_at: new Date(clock.value - 3_600_000).toISOString()
  })

  seedPending(clock, tenants, authRows, {
    id: 't_heal_conflict',
    ownerJid: '233501234567@s.whatsapp.net',
    meId: '233501234567@s.whatsapp.net'
  })

  const result = await service.recoverPending()

  assert.equal(result.adopted, 0)
  assert.equal(tenants.get('t_other').owner_jid, '233501234567:7@s.whatsapp.net', 'existing owner untouched')
  assert.equal(tenants.get('t_heal_conflict').status, 'pending')
  assert.deepEqual(calls.started, [])
})

test('recovery does not repair a tenant from unregistered credentials', async () => {
  const { service, calls, tenants, authRows, runtimes, clock } = setup({ ttlMs: 60_000 })
  const id = 't_heal_seeded'

  seedPending(clock, tenants, authRows, {
    id,
    ownerJid: '233501234567@s.whatsapp.net',
    meId: '233501234567@s.whatsapp.net',
    registered: false
  })

  const result = await service.recoverPending()

  assert.equal(result.adopted, 0)
  assert.equal(result.kept, 1)
  assert.ok(tenants.has(id), 'a real-owner tenant is never deleted')
  assert.deepEqual(calls.started, [])
  assert.deepEqual(calls.deleted, [])
})

/* -------------------------------------------------------------------------- */
/* Lifecycle ordering: cleanup holds the lock, completion queues behind it    */
/* -------------------------------------------------------------------------- */

function deferred() {
  let resolve = null
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

/* Deterministic flush: drains pending microtasks and I/O callbacks. */
const flush = () => new Promise((resolve) => { setImmediate(resolve) })

test('completion queued behind an in-flight cleanup observes the cancelled state', async () => {
  const gate = deferred()
  const { service, calls, runtimes, tenants, authRows } = setup({ stopGate: gate })

  const started = await service.start({ phone: PHONE })
  const tenantId = calls.created[0]

  await service.requestCode(started.sessionId, started.capability)
  runtimes.get(tenantId).link('233501234567:7@s.whatsapp.net')

  /* 1. cleanup acquires the lifecycle lock and parks inside the runtime stop */
  const cleanupPromise = service.cancel(started.sessionId, started.capability)
  await flush()

  assert.deepEqual(calls.stopped, [tenantId], 'cleanup is holding the lock inside stop()')

  /* 2. completion verifies the identity and queues behind that cleanup */
  const completionPromise = service.getStatus(started.sessionId, started.capability)
  await flush()

  /* 3+4. release the lock: cleanup finishes, then completion runs */
  gate.resolve()

  const cancelled = await cleanupPromise
  const late = await completionPromise

  /* 5. the outcome and credentials are consistent */
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(late.ok, false)
  assert.equal(late.reason, 'cancelled')

  assert.deepEqual(calls.owned, [], 'completion never bound ownership')
  assert.deepEqual(calls.markedConnected, [], 'completion never marked the tenant connected')
  assert.deepEqual(calls.deleted, [tenantId])
  assert.equal(authRows.has(`x-bot-${tenantId}`), false)
  assert.equal(service.pendingCount(), 0)

  /* the tenant is gone, so a later poll stays terminal */
  const after = await service.getStatus(started.sessionId, started.capability)
  assert.equal(after.reason, 'cancelled')
})

const PHONE = '+233501234567'

