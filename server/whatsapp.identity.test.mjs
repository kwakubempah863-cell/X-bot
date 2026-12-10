import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const originalCwd = process.cwd()
const originalDataDir = process.env.X_DATA_DIR
const testRoot = mkdtempSync(path.join(os.tmpdir(), 'x-bot-identity-test-'))
const dataDir = path.join(testRoot, 'data')
mkdirSync(dataDir)
process.env.X_DATA_DIR = dataDir
process.chdir(testRoot)

const { WhatsAppRuntime } = await import('./whatsapp.mjs')
const { default: db } = await import('./db.mjs')

after(() => {
  db.close()
  process.chdir(originalCwd)
  if (originalDataDir === undefined) delete process.env.X_DATA_DIR
  else process.env.X_DATA_DIR = originalDataDir
  rmSync(testRoot, { recursive: true, force: true })
})

function makeRuntime(verdicts) {
  const calls = { verify: 0, syncGroups: 0, backfill: 0 }
  const runtime = Object.create(WhatsAppRuntime.prototype)
  const socket = {
    ws: { isOpen: true },
    user: { id: '15551234567@s.whatsapp.net' },
    ended: false,
    end() {
      this.ended = true
    }
  }

  Object.assign(runtime, {
    tenantId: `identity-test-${Math.random().toString(16).slice(2)}`,
    sock: socket,
    status: 'verifying',
    intentionalShutdown: false,
    identityVerifier: async () => {
      calls.verify += 1
      return verdicts.shift()
    },
    connectionGeneration: 1,
    openActivation: null,
    identityAttempt: null,
    registered: false,
    qr: 'pending-qr',
    lastError: null,
    async syncGroups() {
      calls.syncGroups += 1
    },
    async backfillMemberNames() {
      calls.backfill += 1
    }
  })

  return { runtime, socket, calls }
}

test('immediately verified identity follows normal open initialization', async () => {
  const { runtime, calls } = makeRuntime([{ ok: true }])

  assert.equal(await runtime.verifyAndActivate(), true)
  assert.equal(runtime.status, 'connected')
  assert.equal(runtime.registered, true)
  assert.equal(runtime.qr, null)
  assert.equal(calls.verify, 1)
  assert.equal(calls.syncGroups, 1)
  assert.equal(calls.backfill, 1)
})

test('delayed identity activates only after a later successful verification', async () => {
  const { runtime, calls } = makeRuntime([
    { ok: false, temporary: true, reason: 'identity_unavailable' },
    { ok: true }
  ])

  assert.equal(await runtime.verifyAndActivate(), false)
  assert.equal(runtime.status, 'verifying')
  assert.equal(runtime.isConnected(), false)
  assert.equal(calls.syncGroups, 0)

  assert.equal(await runtime.verifyAndActivate(), true)
  assert.equal(runtime.status, 'connected')
  assert.equal(calls.syncGroups, 1)
  assert.equal(calls.backfill, 1)
})

test('delayed identity mismatch never activates the runtime', async () => {
  const { runtime, socket, calls } = makeRuntime([
    { ok: false, temporary: true, reason: 'identity_unavailable' },
    { ok: false, reason: 'identity_mismatch' }
  ])

  assert.equal(await runtime.verifyAndActivate(), false)
  assert.equal(await runtime.verifyAndActivate(), false)
  assert.equal(runtime.status, 'verification_failed')
  assert.equal(runtime.isConnected(), false)
  assert.equal(socket.ended, true)
  assert.equal(calls.syncGroups, 0)
  assert.equal(calls.backfill, 0)
})

test('repeated open verification callbacks share one runtime activation', async () => {
  const { runtime, calls } = makeRuntime([{ ok: true }])
  let releaseSync
  runtime.syncGroups = async () => {
    calls.syncGroups += 1
    await new Promise((resolve) => {
      releaseSync = resolve
    })
  }

  const first = runtime.verifyAndActivate()
  const second = runtime.verifyAndActivate()

  while (!releaseSync) {
    await new Promise((resolve) => setImmediate(resolve))
  }

  assert.equal(calls.verify, 1)
  assert.equal(calls.syncGroups, 1)
  releaseSync()
  assert.deepEqual(await Promise.all([first, second]), [true, true])
  assert.equal(calls.backfill, 1)
})

test('unavailable runtime cannot verify or activate', async () => {
  const { runtime, calls } = makeRuntime([{ ok: true }])
  runtime.sock = null

  assert.equal(await runtime.verifyAndActivate(), false)
  assert.equal(calls.verify, 0)
  assert.equal(calls.syncGroups, 0)

  runtime.sock = { ws: { isOpen: false } }
  assert.equal(await runtime.verifyAndActivate(), false)
  assert.equal(calls.verify, 0)
})

test('message handling remains gated until delayed identity succeeds', async () => {
  const gatedRuntime = Object.create(WhatsAppRuntime.prototype)
  Object.assign(gatedRuntime, {
    sock: { ws: { isOpen: true } },
    status: 'verifying'
  })
  Object.defineProperty(gatedRuntime, 'tenantId', {
    get() {
      throw new Error('message handling passed the connection gate')
    }
  })

  await assert.doesNotReject(gatedRuntime.handleMessage({
    key: {
      remoteJid: '120363000000000000@g.us',
      participant: '15551234567@s.whatsapp.net',
      fromMe: false
    },
    message: { conversation: 'hello' }
  }))

  const { runtime } = makeRuntime([
    { ok: false, temporary: true, reason: 'identity_unavailable' },
    { ok: true }
  ])

  assert.equal(await runtime.verifyAndActivate(), false)
  assert.equal(runtime.isConnected(), false)
  assert.equal(await runtime.verifyAndActivate(), true)
  assert.equal(runtime.isConnected(), true)
})
