/* -------------------------------------------------------------------------- */
/* X: TENANT PHONE PAIRING (Phase 1)                                          */
/*                                                                            */
/* Backend-only flow that links a customer's own WhatsApp number to a new      */
/* tenant, using Baileys' phone-number pairing code.                          */
/*                                                                            */
/* Security model                                                             */
/*  - Every session gets a fresh tenant and its own Baileys auth session       */
/*    (`x-bot-<tenantId>`); the default/admin runtime is never reused.        */
/*  - The session id alone is not access: the creator receives a 256-bit      */
/*    capability, only its SHA-256 hash is stored, and every later call must  */
/*    present the original capability.                                        */
/*  - A tenant only becomes `connected` after the linked WhatsApp identity    */
/*    matches the number that was requested.                                 */
/*  - Sessions expire after ten minutes; expiry/cancel stops the runtime,     */
/*    clears reconnect timers, purges that session's auth rows and removes    */
/*    the tenant if it never linked.                                         */
/* -------------------------------------------------------------------------- */

import { createHash, randomBytes } from 'node:crypto'

import * as defaultStore from './db.mjs'
import { canonicalizePhoneJid } from './db.mjs'
import { botManager as defaultBotManager } from './bot-manager-singleton.mjs'
import { baileysSessionIdFor, countPostgresAuthState, deletePostgresAuthState, readPostgresAuthCreds } from './pg-auth-store.mjs'
import { rateLimit as defaultRateLimit, secureEqual } from './security.mjs'

export const PHONE_PAIRING_TTL_MS = 10 * 60 * 1000
export const MAX_PENDING_PAIRINGS = 20
export const SOCKET_READY_TIMEOUT_MS = 20_000
export const IDENTITY_WATCH_INTERVAL_MS = 3_000

const ADMIN_TENANT_ID = 'default'
const E164_MIN_DIGITS = 8
const E164_MAX_DIGITS = 15
const PAIRING_OWNER_PREFIX = 'pending_'
const PAIRING_OWNER_SUFFIX = '@pair'

export const PAIRING_STATUS = Object.freeze({
  STARTING: 'starting',
  CODE_READY: 'code_ready',
  /* Linked, identity propagation still pending inside the grace window. */
  VERIFYING: 'verifying',
  CONNECTED: 'connected',
  IDENTITY_MISMATCH: 'identity_mismatch',
  FAILED: 'failed',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled'
})

/* -------------------------------------------------------------------------- */
/* Phone number validation                                                    */
/* -------------------------------------------------------------------------- */

/*
 * The project has no E.164 parsing dependency installed, so no country code is
 * ever guessed: the caller must send the number in international form with an
 * explicit `+`. We then enforce the structural E.164 limits that are knowable
 * without a numbering-plan database.
 */
export function normalizePhoneNumber(input) {
  if (typeof input !== 'string') return { ok: false, reason: 'empty' }

  const raw = input.trim()
  if (!raw) return { ok: false, reason: 'empty' }
  if (raw.length > 24) return { ok: false, reason: 'too_long' }
  if (!raw.startsWith('+')) return { ok: false, reason: 'missing_country_code' }

  const compact = raw.replace(/[\s().-]/g, '')

  if (!/^\+\d+$/.test(compact)) return { ok: false, reason: 'malformed' }

  const digits = compact.slice(1)

  if (digits.length < E164_MIN_DIGITS) return { ok: false, reason: 'too_short' }
  if (digits.length > E164_MAX_DIGITS) return { ok: false, reason: 'too_long' }
  if (digits.startsWith('0')) return { ok: false, reason: 'invalid_country_code' }
  if (/^(\d)\1+$/.test(digits)) return { ok: false, reason: 'malformed' }

  return { ok: true, e164: `+${digits}`, digits }
}

/*
 * Extracts the phone part of a linked WhatsApp id. Only phone-addressed JIDs
 * carry a comparable number; a LID (`@lid`) or anything unexpected returns
 * null, which the caller treats as "cannot verify" rather than "match".
 */
export function phoneDigitsFromJid(jid) {
  const value = String(jid ?? '').trim()
  if (!value.includes('@s.whatsapp.net')) return null

  const user = value.split('@')[0].split(':')[0]

  /* Same bounds as normalizePhoneNumber, so JIDs and requests compare cleanly. */
  return /^\d+$/.test(user) && user.length >= E164_MIN_DIGITS && user.length <= E164_MAX_DIGITS
    ? user
    : null
}

/* -------------------------------------------------------------------------- */
/* Capability tokens                                                          */
/* -------------------------------------------------------------------------- */

export function createPairingCapability() {
  return randomBytes(32).toString('base64url')
}

export function hashPairingCapability(capability) {
  return createHash('sha256').update(String(capability ?? ''), 'utf8').digest('hex')
}

/* Constant-time comparison of two capability hashes. */
export function capabilityMatches(expectedHash, suppliedCapability) {
  if (!expectedHash || !suppliedCapability) return false
  return secureEqual(expectedHash, hashPairingCapability(suppliedCapability))
}

export function createPairingTenantId() {
  return `t_${Date.now()}_${randomBytes(4).toString('hex')}`
}

export function isPlaceholderPairingOwner(ownerJid) {
  const value = String(ownerJid ?? '')
  return value.startsWith(PAIRING_OWNER_PREFIX) && value.endsWith(PAIRING_OWNER_SUFFIX)
}

/*
 * The requested number is recorded inside the placeholder owner so restart
 * recovery can still prove that a persisted identity is the number this
 * pairing was created for. Without it, recovery would have no way to validate
 * an interrupted ownership binding and must fail closed.
 */
export function pairingPlaceholderOwner(sessionId, phoneDigits = null) {
  const digits = String(phoneDigits ?? '').replace(/\D/g, '')

  if (/^\d{8,15}$/.test(digits)) {
    return `${PAIRING_OWNER_PREFIX}${digits}_${sessionId}${PAIRING_OWNER_SUFFIX}`
  }

  return `${PAIRING_OWNER_PREFIX}${sessionId}${PAIRING_OWNER_SUFFIX}`
}

/* Requested number recorded by pairingPlaceholderOwner(), or null. */
export function pairingPlaceholderDigits(ownerJid) {
  if (!isPlaceholderPairingOwner(ownerJid)) return null

  const inner = String(ownerJid).slice(
    PAIRING_OWNER_PREFIX.length,
    String(ownerJid).length - PAIRING_OWNER_SUFFIX.length
  )

  const match = /^(\d{8,15})_[0-9a-f]+$/.exec(inner)

  return match ? match[1] : null
}


/* -------------------------------------------------------------------------- */
/* Service                                                                    */
/* -------------------------------------------------------------------------- */

const DEFAULT_LIMITS = {
  createPerIp: { limit: 5, windowMs: 10 * 60 * 1000 },
  createPerPhone: { limit: 3, windowMs: 30 * 60 * 1000 },
  /*
   * Aggregate per-number budgets: starting a fresh session must not buy a
   * fresh code/poll allowance for the same phone number.
   *
   * NOTE: these buckets are process-local (the existing `rateLimit` helper is
   * an in-memory sliding window - no Redis, no extra infrastructure). They
   * reset on restart and are not shared between processes, so a horizontally
   * scaled deployment multiplies the effective allowance. Per-IP and
   * per-number creation limits are enforced the same way.
   */
  codePerSession: { limit: 3, windowMs: 5 * 60 * 1000 },
  codePerPhone: { limit: 6, windowMs: 10 * 60 * 1000 },
  pollPerSession: { limit: 120, windowMs: 60 * 1000 },
  pollPerPhone: { limit: 240, windowMs: 60 * 1000 },
  cancelPerSession: { limit: 5, windowMs: 60 * 1000 }
}

const DEFAULT_IDENTITY_GRACE_MS = 60 * 1000
const TERMINAL_OUTCOME_TTL_MS = 2 * 60 * 1000

/*
 * Per-session lifecycle.
 *
 *   pending ──► verifying ──► completing ──► completed   (terminal success)
 *      │            │             │
 *      └────────────┴─────────────┴──────► cleaning ──► failed (terminal)
 *
 * Completion and cleanup are mutually exclusive: whoever enters the terminal
 * transition first wins, and the other side can never run afterwards. A
 * completed session therefore cannot be cancelled, expired or have its
 * credentials deleted.
 */
const LIFECYCLE = Object.freeze({
  PENDING: 'pending',
  VERIFYING: 'verifying',
  COMPLETING: 'completing',
  COMPLETED: 'completed',
  CLEANING: 'cleaning',
  FAILED: 'failed'
})

/* States from which completion is still allowed to start. */
const COMPLETABLE_LIFECYCLES = new Set([
  LIFECYCLE.PENDING,
  LIFECYCLE.VERIFYING,
  LIFECYCLE.COMPLETING
])

/* Terminal states: no further transition is permitted. */
const TERMINAL_LIFECYCLES = new Set([LIFECYCLE.COMPLETED, LIFECYCLE.FAILED])

/* Terminal status reported to capability holders for each cleanup reason. */
const CLEANUP_STATUS = Object.freeze({
  cancelled: PAIRING_STATUS.CANCELLED,
  expired: PAIRING_STATUS.EXPIRED,
  identity_mismatch: PAIRING_STATUS.IDENTITY_MISMATCH,
  connection_error: PAIRING_STATUS.FAILED
})
const SWEEP_INTERVAL_MS = 30 * 1000
const SOCKET_POLL_INTERVAL_MS = 250
const AUTH_DELETE_ATTEMPTS = 2
const AUTH_DELETE_SETTLE_MS = 100
/* Bounded retries for the "tenant is connected" write that finalizes a pairing. */
const MARK_CONNECTED_ATTEMPTS = 3

export function createTenantPairingService(options = {}) {
  const botManager = options.botManager || defaultBotManager
  const store = options.store || defaultStore
  const authStore = options.authStore || {
    sessionIdFor: baileysSessionIdFor,
    deleteSession: deletePostgresAuthState,
    readCreds: readPostgresAuthCreds,
    countSession: countPostgresAuthState
  }
  const rateLimiter = options.rateLimit || defaultRateLimit
  const now = options.now || (() => Date.now())
  const logger = options.logger || console

  const config = {
    ttlMs: Number(options.ttlMs) > 0 ? Number(options.ttlMs) : PHONE_PAIRING_TTL_MS,
    maxPending: Number(options.maxPending) > 0 ? Number(options.maxPending) : MAX_PENDING_PAIRINGS,
    readyTimeoutMs: Number(options.readyTimeoutMs) >= 0
      ? Number(options.readyTimeoutMs)
      : SOCKET_READY_TIMEOUT_MS,
    identityGraceMs: Number(options.identityGraceMs) > 0
      ? Number(options.identityGraceMs)
      : DEFAULT_IDENTITY_GRACE_MS,
    watchIntervalMs: Number(options.watchIntervalMs) > 0
      ? Number(options.watchIntervalMs)
      : IDENTITY_WATCH_INTERVAL_MS,
    limits: { ...DEFAULT_LIMITS, ...(options.limits || {}) }
  }

  /* Only *incomplete* pairings live here; completed ones move to `outcomes`. */
  const sessions = new Map()
  /* sessionId -> terminal outcome (success or failure), capability-gated. */
  const outcomes = new Map()

  let sweepTimer = null

  const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.() })
  const limit = (key, bucket) => rateLimiter(key, bucket.limit, bucket.windowMs)
  const failure = (status, error, reason = null) => ({ ok: false, status, error, reason })

  /*
   * Per-session lifecycle mutex (FIFO, non-reentrant).
   *
   * Every terminal transition - completion and cleanup - runs inside it, so
   * ownership binding can never interleave with credential deletion. Callers
   * that never acquire it (status polls, watcher ticks) stay lock-free.
   *
   * `finally` always releases, so a rejected operation cannot wedge the queue.
   */
  function acquireLifecycleLock(session) {
    const previous = session.lockTail || Promise.resolve()
    let release = null
    const current = new Promise((resolve) => { release = resolve })

    session.lockTail = previous.then(() => current, () => current)

    const waitForTurn = previous.then(() => release, () => release)

    return waitForTurn
  }

  async function withLifecycleLock(session, fn) {
    const release = await acquireLifecycleLock(session)

    try {
      return await fn()
    } finally {
      release()
    }
  }

  function isExpired(session) {
    return now() >= session.expiresAt
  }

  function safeStatus(runtime) {
    try {
      return runtime?.getStatus?.() || {}
    } catch {
      return {}
    }
  }

  /* Is a runtime currently tracked for this tenant? (works with either API) */
  function runtimeTracked(tenantId) {
    if (typeof botManager.has === 'function') return botManager.has(tenantId)
    return Boolean(botManager.get?.(tenantId))
  }

  /*
   * Persisting `connected` is part of finalizing a pairing, not a best-effort
   * side effect: a tenant that cannot be marked connected must never be
   * reported as paired. Retried a small, bounded number of times.
   */
  function persistTenantConnected(tenantId, label = 'pairing') {
    for (let attempt = 1; attempt <= MARK_CONNECTED_ATTEMPTS; attempt += 1) {
      try {
        store.markTenantConnected(tenantId)
        return true
      } catch (error) {
        logger.warn(
          `[X PAIRING] ${label}: could not persist connected status for ${tenantId} (attempt ${attempt}/${MARK_CONNECTED_ATTEMPTS}):`,
          error?.message || error
        )
      }
    }

    return false
  }

  function socketIsOpen(runtime) {
    const ws = runtime?.sock?.ws
    if (!ws) return false
    if (typeof ws.isOpen === 'boolean') return ws.isOpen
    if (typeof ws.readyState === 'number') return ws.readyState === 1
    return false
  }

  async function waitForSocketReady(runtime, timeoutMs) {
    const deadline = now() + timeoutMs

    for (;;) {
      if (socketIsOpen(runtime)) return true
      if (['connected', 'verifying'].includes(safeStatus(runtime).status)) return true
      if (['logged_out', 'error'].includes(safeStatus(runtime).status)) return false
      if (now() >= deadline) return false
      await delay(SOCKET_POLL_INTERVAL_MS)
    }
  }

  /*
   * Terminal outcomes are final: a completed pairing can never be downgraded to
   * cancelled/expired by a racing cleanup.
   */
  function recordOutcome(session, status, { completed = false } = {}) {
    const existing = outcomes.get(session.id)

    if (existing?.completed && !completed) return existing

    const outcome = {
      capabilityHash: session.capabilityHash,
      status,
      completed,
      phone: session.phoneE164,
      at: now()
    }

    outcomes.set(session.id, outcome)

    return outcome
  }

  function purgeOutcomes() {
    for (const [id, outcome] of outcomes) {
      if (now() - outcome.at > TERMINAL_OUTCOME_TTL_MS) outcomes.delete(id)
    }
  }

  /* Background purge so terminal outcomes expire without another request. */
  function ensureSweepTimer() {
    if (sweepTimer) return

    sweepTimer = setInterval(() => {
      purgeOutcomes()
      void sweep()
    }, SWEEP_INTERVAL_MS)

    sweepTimer.unref?.()
  }

  /* Payload for a session whose pairing completed (used by every read path). */
  function completedPayload(session) {
    return {
      ok: true,
      status: PAIRING_STATUS.CONNECTED,
      phone: session.phoneE164,
      hasCode: false,
      error: null,
      expiresAt: null,
      completed: true
    }
  }

  function completedOutcome(sessionId) {
    const outcome = outcomes.get(sessionId)
    return outcome?.completed ? outcome : null
  }

  function authorize(sessionId, capability) {
    const id = String(sessionId ?? '').trim()
    const session = sessions.get(id)

    if (!session) {
      const outcome = outcomes.get(id)

      if (outcome && capabilityMatches(outcome.capabilityHash, capability)) {
        if (outcome.completed) {
          return { ok: true, completed: true, outcome }
        }

        return failure(409, 'This pairing session has already ended.', outcome.status)
      }

      return failure(404, 'Pairing session not found.')
    }

    if (!capabilityMatches(session.capabilityHash, capability)) {
      return failure(401, 'Pairing capability is missing or invalid.')
    }

    return { ok: true, session }
  }

  /* ------------------------------------------------------------------------ */
  /* Start a pairing session                                                   */
  /* ------------------------------------------------------------------------ */

  async function start({ phone, displayName = null, clientIp = null } = {}) {
    const normalized = normalizePhoneNumber(phone)

    if (!normalized.ok) {
      return failure(
        400,
        'Send the number in international format, for example +233501234567.',
        normalized.reason
      )
    }

    const ipLimit = limit(`pair:create:ip:${clientIp || 'unknown'}`, config.limits.createPerIp)
    if (!ipLimit.allowed) {
      return { ...failure(429, 'Too many pairing requests. Try again later.'), retryAfter: ipLimit.retryAfter }
    }

    const phoneLimit = limit(`pair:create:phone:${normalized.e164}`, config.limits.createPerPhone)
    if (!phoneLimit.allowed) {
      return { ...failure(429, 'Too many pairing requests for this number.'), retryAfter: phoneLimit.retryAfter }
    }

    await sweep()
    ensureSweepTimer()

    if (sessions.size >= config.maxPending) {
      return failure(429, 'Too many pairing sessions are in progress. Try again shortly.')
    }

    const sessionId = randomBytes(16).toString('hex')
    const capability = createPairingCapability()
    const tenantId = createPairingTenantId()

    /* A customer may never be paired onto the admin tenant. */
    if (!tenantId || tenantId === ADMIN_TENANT_ID) {
      return failure(503, 'Pairing is temporarily unavailable.')
    }

    let tenant = null

    try {
      tenant = store.createTenant({
        id: tenantId,
        ownerJid: pairingPlaceholderOwner(sessionId, normalized.digits),
        displayName: displayName ? String(displayName).slice(0, 80) : null,
        authFolder: `./auth/x-${tenantId}`,
        notes: 'Pending phone pairing'
      })
    } catch (error) {
      logger.warn('[X PAIRING] tenant creation failed:', error?.message || error)
      return failure(503, 'Pairing is temporarily unavailable.')
    }

    if (!tenant) return failure(503, 'Pairing is temporarily unavailable.')

    const session = {
      id: sessionId,
      tenantId,
      capabilityHash: hashPairingCapability(capability),
      phoneE164: normalized.e164,
      phoneDigits: normalized.digits,
      status: PAIRING_STATUS.STARTING,
      lifecycle: LIFECYCLE.PENDING,
      code: null,
      error: null,
      verified: false,
      createdTenant: true,
      createdAt: now(),
      expiresAt: now() + config.ttlMs,
      firstPendingAt: null,
      timer: null,
      watcher: null,
      lockTail: null,
      cleanupResult: null,
      runtime: null
    }

    sessions.set(sessionId, session)

    session.timer = setTimeout(() => { void expireSession(sessionId) }, config.ttlMs)
    session.timer.unref?.()

    const identityVerifier = async () => verifyIdentity(session)

    try {
      const runtime = await botManager.start(tenantId, { identityVerifier })

      session.runtime = runtime

      /*
       * Guard this runtime: the shared connection handler marks a tenant
       * connected the moment the socket opens. The manager installs this
       * verifier before connect() so even an immediate open is checked.
       */
      if (runtime && typeof runtime === 'object') {
        runtime.identityVerifier = identityVerifier
      }
    } catch (error) {
      logger.warn('[X PAIRING] runtime start failed:', error?.message || error)
      await cleanup(session, 'runtime_start_failed')
      return failure(503, 'Pairing is temporarily unavailable.')
    }

    return {
      ok: true,
      sessionId,
      capability,
      phone: session.phoneE164,
      status: session.status,
      expiresAt: new Date(session.expiresAt).toISOString()
    }
  }


  /* ------------------------------------------------------------------------ */
  /* Pairing code                                                              */
  /* ------------------------------------------------------------------------ */

  async function requestCode(sessionId, capability) {
    const authorized = authorize(sessionId, capability)
    if (!authorized.ok) return authorized

    if (authorized.completed) {
      return failure(409, 'This session is already connected.')
    }

    const session = authorized.session

    if (isExpired(session)) {
      await cleanup(session, 'expired')
      return failure(410, 'This pairing session has expired.')
    }

    if (session.status === PAIRING_STATUS.CONNECTED) {
      return failure(409, 'This session is already connected.')
    }

    const codeLimit = limit(`pair:code:${session.id}`, config.limits.codePerSession)
    if (!codeLimit.allowed) {
      return {
        ...failure(429, 'Too many pairing code requests. Wait before trying again.'),
        retryAfter: codeLimit.retryAfter
      }
    }

    /* Aggregate budget per number, so a new session cannot reset it. */
    const phoneCodeLimit = limit(`pair:code:phone:${session.phoneE164}`, config.limits.codePerPhone)
    if (!phoneCodeLimit.allowed) {
      return {
        ...failure(429, 'Too many pairing code requests for this number.'),
        retryAfter: phoneCodeLimit.retryAfter
      }
    }

    const runtime = session.runtime || botManager.get(session.tenantId)

    if (!runtime) {
      return failure(503, 'WhatsApp is still starting. Try again in a moment.')
    }

    if (!(await waitForSocketReady(runtime, config.readyTimeoutMs))) {
      return failure(503, 'WhatsApp is still starting. Try again in a moment.')
    }

    let code = null

    try {
      code = await runtime.pairingCode(session.phoneDigits)
    } catch (error) {
      /* Message only - Baileys errors can carry connection details. */
      logger.warn('[X PAIRING] pairing code request failed:', error?.message || error)
      session.error = 'code_request_failed'
      return failure(502, 'WhatsApp did not accept the pairing request. Try again.')
    }

    const normalizedCode = String(code ?? '').trim().toUpperCase()

    if (!/^[A-Z0-9]{4,12}$/.test(normalizedCode)) {
      logger.warn('[X PAIRING] unexpected pairing code format')
      return failure(502, 'WhatsApp did not return a usable pairing code. Try again.')
    }

    session.code = normalizedCode
    session.status = PAIRING_STATUS.CODE_READY
    session.error = null

    startWatching(session)

    return {
      ok: true,
      code: session.code,
      status: session.status,
      phone: session.phoneE164,
      expiresAt: new Date(session.expiresAt).toISOString()
    }
  }
/* ------------------------------------------------------------------------ */
  /* Status                                                                    */
  /* ------------------------------------------------------------------------ */

  async function getStatus(sessionId, capability) {
    const authorized = authorize(sessionId, capability)
    if (!authorized.ok) return authorized

    /* A completed pairing keeps reporting success while its outcome record
     * lives, without staying in pending accounting. */
    if (authorized.completed) {
      return {
        ...completedPayload({ phoneE164: authorized.outcome.phone || null })
      }
    }

    const session = authorized.session

    if (isExpired(session)) {
      await cleanup(session, 'expired')

      /* Completion may have won the lock while we were expiring. */
      if (completedOutcome(session.id)) return completedPayload(session)

      return failure(410, 'This pairing session has expired.')
    }

    const pollLimit = limit(`pair:poll:${session.id}`, config.limits.pollPerSession)
    if (!pollLimit.allowed) {
      return { ...failure(429, 'Too many status checks.'), retryAfter: pollLimit.retryAfter }
    }

    const phonePollLimit = limit(`pair:poll:phone:${session.phoneE164}`, config.limits.pollPerPhone)
    if (!phonePollLimit.allowed) {
      return {
        ...failure(429, 'Too many status checks for this number.'),
        retryAfter: phonePollLimit.retryAfter
      }
    }

    await refreshSession(session)

    const live = sessions.get(session.id)

    if (!live) {
      const outcome = outcomes.get(session.id)

      if (outcome?.completed) return completedPayload(session)

      /* Report the recorded terminal state, not a transient error label. */
      return failure(409, 'This pairing session has ended.', outcome?.status || session.error || session.status)
    }

    return {
      ok: true,
      status: session.status,
      phone: session.phoneE164,
      hasCode: Boolean(session.code),
      error: session.error ? 'Pairing did not complete.' : null,
      expiresAt: new Date(session.expiresAt).toISOString()
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Cancel                                                                    */
  /* ------------------------------------------------------------------------ */

  async function cancel(sessionId, capability) {
    const authorized = authorize(sessionId, capability)
    if (!authorized.ok) return authorized

    if (authorized.completed) {
      /* Never tear down a tenant that already linked. */
      return failure(409, 'This session is already connected.')
    }

    const session = authorized.session
    const cancelLimit = limit(`pair:cancel:${session.id}`, config.limits.cancelPerSession)

    if (!cancelLimit.allowed) {
      return { ...failure(429, 'Too many cancellation attempts.'), retryAfter: cancelLimit.retryAfter }
    }

    const cleanupResult = await cleanup(session, 'cancelled')

    /*
     * Completion may have won the lock while the cancel was queued. Report the
     * truth instead of pretending the tenant was torn down.
     */
    if (completedOutcome(session.id)) {
      return failure(409, 'This session is already connected.')
    }

    return {
      ok: true,
      status: PAIRING_STATUS.CANCELLED,
      cleanupComplete: cleanupResult.ok
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Identity verification (authenticated state only)                          */
  /* ------------------------------------------------------------------------ */

  /*
   * Baileys `requestPairingCode()` seeds `creds.me` with the *requested* number
   * (socket.js:601-606) and `sock.user` is merely a getter over `creds.me`, so
   * neither proves that WhatsApp accepted the link.
   *
   * Two server-driven signals do:
   *
   *  1. `creds.registered === true` - set only in the server-driven
   *     `link_code_companion_reg` handler (messages-recv.js:940).
   *  2. `creds.account` - written only by `configureSuccessfulPairing()`
   *     (validate-connection.js:190-198), which sets `deviceSignature` only
   *     after the server's signed device identity passes HMAC *and* Curve
   *     verification (`:166`). `initAuthCreds()` and the pre-seed path never
   *     create `account`, so it cannot be forged by the seeded identity.
   *
   * The second signal covers the case where pair-success is processed but the
   * registration notification is delayed or lost. Both require the persisted
   * `me.id` to match the requested number, so a pre-seeded identity is never
   * accepted on its own.
   */
  function hasBytes(value) {
    if (!value) return false
    if (typeof value.length === 'number' && value.length > 0) return true
    return Array.isArray(value?.data) && value.data.length > 0
  }

  function hasPairingEvidence(creds) {
    if (creds?.registered === true) return true

    const account = creds?.account

    if (!account || typeof account !== 'object') return false

    /* All three are written together by configureSuccessfulPairing(). */
    return hasBytes(account.details) &&
      hasBytes(account.accountSignature) &&
      hasBytes(account.deviceSignature)
  }

  async function verifyIdentity(session) {
    const sessionKey = authStore.sessionIdFor(session.tenantId)
    let creds = null

    try {
      creds = await authStore.readCreds(sessionKey)
    } catch (error) {
      logger.warn('[X PAIRING] could not read session credentials:', error?.message || error)
      return { ok: false, temporary: true, reason: 'credentials_unavailable' }
    }

    /* Not linked yet - temporary, never a mismatch. */
    if (!hasPairingEvidence(creds)) {
      return { ok: false, temporary: true, reason: 'not_linked' }
    }

    const rawJid = String(creds?.me?.id || '')
    const canonicalJid = canonicalizePhoneJid(rawJid)
    const digits = phoneDigitsFromJid(rawJid)

    /* A LID-only or absent identity can never be matched to the number. */
    if (!canonicalJid || !digits) {
      return { ok: false, temporary: true, reason: 'identity_unavailable' }
    }

    if (digits !== session.phoneDigits) {
      return { ok: false, reason: 'identity_mismatch' }
    }

    return { ok: true, jid: canonicalJid }
  }

  /* ------------------------------------------------------------------------ */
  /* Completion                                                                */
  /* ------------------------------------------------------------------------ */

  /*
   * Success path (runs under the lifecycle lock).
   *
   * Ordering matters: ownership is bound and read back *before* the session is
   * declared completed, and the lifecycle is flipped to COMPLETED before the
   * session leaves the pending map. From that moment cleanup can no longer run
   * against this session, so its runtime, tenant and credentials are safe.
   */
  async function completeSession(session, authenticatedJid) {
    return withLifecycleLock(session, () => completeSessionLocked(session, authenticatedJid))
  }

  async function completeSessionLocked(session, authenticatedJid) {
    /* Two simultaneous completions: the second is a no-op success. */
    if (session.lifecycle === LIFECYCLE.COMPLETED) return true

    /* Cancellation or expiry already won: completion must not resurrect it. */
    if (!COMPLETABLE_LIFECYCLES.has(session.lifecycle)) return false

    session.lifecycle = LIFECYCLE.COMPLETING

    const canonicalJid = canonicalizePhoneJid(authenticatedJid) || String(authenticatedJid)

    try {
      store.setTenantOwner(session.tenantId, canonicalJid)
    } catch (error) {
      logger.warn('[X PAIRING] owner binding failed:', error?.message || error)
      session.error = 'ownership_failed'
      await runCleanup(session, 'ownership_failed')
      return false
    }

    let tenant = null

    try {
      tenant = store.getTenant(session.tenantId)
    } catch {
      tenant = null
    }

    const storedOwner = tenant?.owner_jid
      ? canonicalizePhoneJid(tenant.owner_jid) || String(tenant.owner_jid)
      : null

    if (!tenant || storedOwner !== canonicalJid) {
      /* Never report success for ownership we cannot prove. */
      session.error = 'ownership_failed'
      await runCleanup(session, 'ownership_failed')
      return false
    }

    /*
     * A pairing is only durable once the tenant's connected status is stored.
     * If every attempt fails, keep the session live (timer and watcher stay
     * armed so the next reconciliation retries) and leave the tenant `pending`
     * with its canonical owner bound, which restart recovery can repair.
     */
    if (!persistTenantConnected(session.tenantId, 'pairing')) {
      session.lifecycle = LIFECYCLE.VERIFYING
      session.status = PAIRING_STATUS.VERIFYING
      session.error = 'status_persist_failed'
      return false
    }

    session.verified = true
    session.lifecycle = LIFECYCLE.COMPLETED
    session.status = PAIRING_STATUS.CONNECTED
    session.code = null
    session.error = null

    /* Only a durable pairing releases its timer and watcher. */
    if (session.timer) {
      clearTimeout(session.timer)
      session.timer = null
    }

    stopWatching(session)

    sessions.delete(session.id)
    recordOutcome(session, PAIRING_STATUS.CONNECTED, { completed: true })

    return true
  }

  /* ------------------------------------------------------------------------ */
  /* Watcher + reconciliation                                                  */
  /* ------------------------------------------------------------------------ */

  function startWatching(session) {
    if (session.watcher) return
    session.watcher = setInterval(() => { void refreshSession(session) }, config.watchIntervalMs)
    session.watcher.unref?.()
  }

  function stopWatching(session) {
    if (!session.watcher) return
    clearInterval(session.watcher)
    session.watcher = null
  }

  /*
   * Server-side reconciliation. Runs on a timer once a code is issued, so a
   * delayed identity is retried, a rejected identity is torn down, and a
   * mismatched link is cleaned up even if the client never polls again.
   */
  async function refreshSession(session) {
    if (!sessions.has(session.id)) return session.status

    const runtime = session.runtime || botManager.get(session.tenantId)
    if (!runtime) return session.status

    const status = safeStatus(runtime)

    /* The runtime guard rejected the linked identity: terminal, no grace. */
    if (status.status === 'verification_failed') {
      session.status = PAIRING_STATUS.IDENTITY_MISMATCH
      session.error = 'identity_mismatch'
      await cleanup(session, 'identity_mismatch')
      return session.status
    }

    /* The runtime is gone for good, so no identity can arrive any more. */
    if (status.status === 'logged_out' || status.status === 'error') {
      session.status = PAIRING_STATUS.FAILED
      session.error = 'connection_error'
      await cleanup(session, 'connection_error')
      return session.status
    }

    if (!['connected', 'verifying'].includes(status.status)) {
      if (status.lastError) session.error = 'connection_error'
      return session.status
    }

    const verdict = await verifyIdentity(session)

    if (verdict.ok) {
      if (typeof runtime.verifyAndActivate !== 'function') {
        session.status = PAIRING_STATUS.VERIFYING
        session.error = 'runtime_unavailable'
        return session.status
      }

      const activated = await runtime.verifyAndActivate()
      if (!activated) {
        const currentStatus = safeStatus(runtime)

        if (currentStatus.status === 'verification_failed') {
          session.status = PAIRING_STATUS.IDENTITY_MISMATCH
          session.error = 'identity_mismatch'
          await cleanup(session, 'identity_mismatch')
          return session.status
        }

        session.status = PAIRING_STATUS.VERIFYING
        session.error = 'runtime_unavailable'
        return session.status
      }

      await completeSession(session, verdict.jid)
      return session.status
    }

    if (verdict.temporary) {
      /*
       * A terminal transition (cancel/expiry) may have won while we waited.
       * `cleaning` counts too: the decision is already made, so the session must
       * not report a fresh "verifying" status.
       */
      if (TERMINAL_LIFECYCLES.has(session.lifecycle) || session.lifecycle === LIFECYCLE.CLEANING) {
        return session.status
      }

      session.status = PAIRING_STATUS.VERIFYING
      session.error = verdict.reason

      if (session.lifecycle === LIFECYCLE.PENDING) session.lifecycle = LIFECYCLE.VERIFYING
      if (!session.firstPendingAt) session.firstPendingAt = now()

      /* Bounded grace: unresolved identity eventually fails. */
      if (now() - session.firstPendingAt >= config.identityGraceMs) {
        session.status = PAIRING_STATUS.FAILED
        session.error = 'identity_timeout'
        await cleanup(session, 'identity_timeout')
      }

      return session.status
    }

    session.status = PAIRING_STATUS.IDENTITY_MISMATCH
    session.error = 'identity_mismatch'
    await cleanup(session, 'identity_mismatch')

    return session.status
  }

  async function expireSession(sessionId) {
    const session = sessions.get(sessionId)

    if (!session) return
    if (TERMINAL_LIFECYCLES.has(session.lifecycle)) return
    if (!isExpired(session)) return

    await cleanup(session, 'expired')
  }

  /* ------------------------------------------------------------------------ */
  /* Cleanup                                                                   */
  /* ------------------------------------------------------------------------ */

  /*
   * Deletes one session's rows, then proves the deletion stuck. A credential
   * write can land after `stop()`, so a second pass runs when rows reappear.
   */
  async function purgeAuthSession(sessionKey) {
    const errors = []

    if (!sessionKey) return errors

    for (let attempt = 0; attempt < AUTH_DELETE_ATTEMPTS; attempt += 1) {
      try {
        await authStore.deleteSession(sessionKey)
      } catch (error) {
        errors.push('auth_cleanup')
        logger.warn('[X PAIRING] auth cleanup failed:', error?.message || error)
        return errors
      }

      /* Give an already-queued creds.update time to land before verifying. */
      await delay(AUTH_DELETE_SETTLE_MS)

      let remaining = 0

      try {
        remaining = await authStore.countSession(sessionKey)
      } catch {
        remaining = 0
      }

      if (!remaining) return errors

      /* A late write recreated the rows: delete again. */
    }

    return errors
  }

  /*
   * Terminal cleanup. Serialized against completion by the lifecycle lock, so
   * a session that completes while cleanup is queued is never torn down.
   * Idempotent: a second caller receives the recorded result of the first.
   */
  async function cleanup(session, reason) {
    return withLifecycleLock(session, () => runCleanup(session, reason))
  }

  /* Assumes the lifecycle lock is held (or that completion handed over). */
  async function runCleanup(session, reason) {
    /* A completed pairing must never be torn down by pending cleanup. */
    if (session.lifecycle === LIFECYCLE.COMPLETED) {
      return { ok: true, skipped: true, reason: 'completed', errors: [] }
    }

    /* Idempotent: replay the recorded outcome instead of tearing down twice. */
    if (session.lifecycle === LIFECYCLE.FAILED) {
      return session.cleanupResult || { ok: true, skipped: true, errors: [] }
    }

    session.lifecycle = LIFECYCLE.CLEANING

    const errors = []

    stopWatching(session)

    if (session.timer) {
      clearTimeout(session.timer)
      session.timer = null
    }

    /* Settle the runtime before touching persisted credentials. */
    try {
      await botManager.stop(session.tenantId)
    } catch (error) {
      errors.push('runtime_stop')
      logger.warn('[X PAIRING] runtime stop failed:', error?.message || error)
    }

    /*
     * Re-read the lifecycle after the await. The lock makes a completion here
     * impossible, but an explicit check keeps the invariant local to this
     * function instead of relying on the caller.
     */
    if (session.lifecycle === LIFECYCLE.COMPLETED) {
      return { ok: true, skipped: true, reason: 'completed', errors: [] }
    }

    errors.push(...(await purgeAuthSession(authStore.sessionIdFor(session.tenantId))))

    if (session.createdTenant) {
      try {
        const tenant = store.getTenant(session.tenantId)

        /* Never delete a tenant that reached a live state. */
        if (tenant && tenant.status !== 'connected') {
          store.deleteTenant(session.tenantId)
        }
      } catch (error) {
        errors.push('tenant_cleanup')
        logger.warn('[X PAIRING] tenant cleanup failed:', error?.message || error)
      }
    }

    session.status = CLEANUP_STATUS[reason] || PAIRING_STATUS.FAILED
    session.code = null
    session.lifecycle = LIFECYCLE.FAILED

    sessions.delete(session.id)
    recordOutcome(session, session.status)

    const result = { ok: errors.length === 0, errors }
    session.cleanupResult = result

    return result
  }

  /*
   * Purges expired pending sessions and terminal outcomes. Safe to call at any
   * time and on every start/recovery.
   */
  async function sweep() {
    purgeOutcomes()

    const expired = [...sessions.values()].filter(
      (session) => !TERMINAL_LIFECYCLES.has(session.lifecycle) && isExpired(session)
    )

    await Promise.all(expired.map((session) => cleanup(session, 'expired')))
  }

  /* ------------------------------------------------------------------------ */
  /* Restart recovery (non-destructive)                                        */
  /* ------------------------------------------------------------------------ */

  function tenantAgeMs(tenant) {
    const createdAt = Date.parse(tenant?.created_at || '')
    if (!Number.isFinite(createdAt)) return null
    return now() - createdAt
  }

  /*
   * Only genuinely incomplete pairings are eligible here, and only when every
   * record proves it: still `pending`, still placeholder-owned, no runtime,
   * older than the TTL, and no registered Baileys credentials.
   *
   * A linked-but-offline tenant keeps `registered` credentials, so it is never
   * mistaken for an abandoned pairing. Connected tenants, the admin tenant and
   * anything with an unknown credential state are always kept.
   */
  /*
   * A pairing that linked its device but never reached a terminal state is
   * repaired instead of deleted: deleting it would lock the number (owner_jid
   * is UNIQUE) and lose a working device.
   *
   * Two shapes are recoverable:
   *  - placeholder owner  -> the pairing never bound ownership (crash between
   *                          link and binding);
   *  - canonical owner    -> ownership was bound but the connected status was
   *                          never stored (status write failure).
   *
   * Returns the canonical JID that recovery may trust, or null when any
   * identity/ownership rule fails and the tenant must be left untouched.
   */
  function resolveRecoveredIdentity(tenant, creds) {
    const rawJid = String(creds?.me?.id || '')
    const canonicalJid = canonicalizePhoneJid(rawJid)
    const digits = phoneDigitsFromJid(rawJid)

    if (!canonicalJid || !digits) {
      logger.warn(`[X PAIRING] recovery kept ${tenant.id}: linked identity is not a usable phone number`)
      return null
    }

    if (isPlaceholderPairingOwner(tenant.owner_jid)) {
      const expectedDigits = pairingPlaceholderDigits(tenant.owner_jid)

      if (!expectedDigits) {
        /* Placeholder without a recorded number: the request cannot be proven. */
        logger.warn(`[X PAIRING] recovery kept ${tenant.id}: requested number is not recorded`)
        return null
      }

      if (digits !== expectedDigits) {
        logger.warn(`[X PAIRING] recovery kept ${tenant.id}: linked identity does not match the requested number`)
        return null
      }

      let conflicting = null
      try {
        conflicting = typeof store.getTenantByOwner === 'function'
          ? store.getTenantByOwner(canonicalJid)
          : null
      } catch {
        conflicting = null
      }

      if (conflicting && conflicting.id !== tenant.id) {
        logger.warn(`[X PAIRING] recovery kept ${tenant.id}: another tenant owns that number`)
        return null
      }

      try {
        store.setTenantOwner(tenant.id, canonicalJid)
      } catch (error) {
        /* A UNIQUE conflict means another tenant owns the number: never steal it. */
        logger.warn(`[X PAIRING] recovery could not adopt ${tenant.id}:`, error?.message || error)
        return null
      }

      let updated = null

      try {
        updated = store.getTenant(tenant.id)
      } catch {
        updated = null
      }

      const storedOwner = updated?.owner_jid
        ? canonicalizePhoneJid(updated.owner_jid) || String(updated.owner_jid)
        : null

      if (!updated || storedOwner !== canonicalJid) {
        logger.warn(`[X PAIRING] recovery could not verify ownership for ${tenant.id}`)
        return null
      }

      return canonicalJid
    }

    /*
     * Ownership was already bound but the pairing never completed. Re-validate
     * the stored owner against the authenticated identity; never trust it.
     */
    const boundOwner = canonicalizePhoneJid(tenant.owner_jid)

    if (!boundOwner) {
      logger.warn(`[X PAIRING] recovery kept ${tenant.id}: owner is not a canonical phone number`)
      return null
    }

    if (boundOwner !== canonicalJid) {
      logger.warn(`[X PAIRING] recovery kept ${tenant.id}: owner does not match the linked identity`)
      return null
    }

    let conflicting = null

    try {
      conflicting = typeof store.getTenantByOwner === 'function'
        ? store.getTenantByOwner(canonicalJid)
        : null
    } catch {
      conflicting = null
    }

    if (conflicting && conflicting.id !== tenant.id) {
      logger.warn(`[X PAIRING] recovery kept ${tenant.id}: another tenant owns that number`)
      return null
    }

    return canonicalJid
  }

  /*
   * Finish a recovered pairing: persist the connected status, then make the
   * runtime live. Recovery only reports success when the tenant is stored as
   * connected *and* a runtime is tracked for it.
   */
  async function activateRecoveredTenant(tenant) {
    if (!persistTenantConnected(tenant.id, 'recovery')) return false

    /* Idempotent: never run two runtimes for one tenant. */
    if (runtimeTracked(tenant.id)) return true

    try {
      await botManager.start(tenant.id)
    } catch (error) {
      logger.warn(`[X PAIRING] recovery could not start ${tenant.id}:`, error?.message || error)
      return false
    }

    if (!runtimeTracked(tenant.id)) {
      logger.warn(`[X PAIRING] recovery started ${tenant.id} but no runtime is tracked`)
      return false
    }

    return true
  }

  async function recoverPending() {
    const summary = { scanned: 0, cleaned: 0, kept: 0, adopted: 0, failed: 0 }
    let tenants = []

    try {
      tenants = store.listTenants() || []
    } catch (error) {
      logger.warn('[X PAIRING] recovery could not list tenants:', error?.message || error)
      return { ok: false, ...summary }
    }

    for (const tenant of tenants) {
      if (!tenant?.id || tenant.id === ADMIN_TENANT_ID) continue

      summary.scanned += 1

      if (tenant.status === 'pending') {
        const age = tenantAgeMs(tenant)
        if (age === null || age < config.ttlMs) {
          summary.kept += 1
          continue
        }

        const sessionKey = authStore.sessionIdFor(tenant.id)
        let creds = null
        let credsKnown = true

        try {
          creds = await authStore.readCreds(sessionKey)
        } catch (error) {
          credsKnown = false
          logger.warn('[X PAIRING] recovery could not read credentials:', error?.message || error)
        }

        if (!credsKnown) {
          summary.kept += 1
          continue
        }

        const placeholderOwned = isPlaceholderPairingOwner(tenant.owner_jid)

        if (!hasPairingEvidence(creds)) {
          if (!placeholderOwned) {
            summary.kept += 1
            continue
          }

          const errors = []

          try {
            await botManager.stop(tenant.id)
          } catch (error) {
            errors.push('runtime_stop')
            logger.warn('[X PAIRING] recovery stop failed:', error?.message || error)
          }

          errors.push(...(await purgeAuthSession(sessionKey)))

          try {
            store.deleteTenant(tenant.id)
          } catch (error) {
            errors.push('tenant_cleanup')
            logger.warn('[X PAIRING] recovery delete failed:', error?.message || error)
          }

          if (errors.length) summary.failed += 1
          else summary.cleaned += 1

          continue
        }

        if (resolveRecoveredIdentity(tenant, creds)) {
          const alreadyTracked = runtimeTracked(tenant.id)
          if (await activateRecoveredTenant(tenant)) {
            if (alreadyTracked) summary.kept += 1
            else summary.adopted += 1
          } else {
            summary.failed += 1
          }
        } else {
          summary.kept += 1
        }

        continue
      }

      summary.kept += 1
      continue
    }

    if (summary.cleaned || summary.adopted || summary.failed) {
      logger.log(
        `[X PAIRING] recovery: scanned ${summary.scanned}, adopted ${summary.adopted}, cleaned ${summary.cleaned}, kept ${summary.kept}, failed ${summary.failed}`
      )
    }

    return { ok: summary.failed === 0, ...summary }
  }

  function stopAllTimers() {
    if (sweepTimer) {
      clearInterval(sweepTimer)
      sweepTimer = null
    }

    for (const session of sessions.values()) {
      stopWatching(session)

      if (session.timer) {
        clearTimeout(session.timer)
        session.timer = null
      }
    }
  }

  function pendingCount() {
    return sessions.size
  }

  return {
    start,
    requestCode,
    getStatus,
    cancel,
    recoverPending,
    sweep,
    stopAllTimers,
    pendingCount,
    config
  }
}

export const tenantPairingService = createTenantPairingService()

