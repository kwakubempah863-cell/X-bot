import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const originalCwd = process.cwd()
const originalDataDir = process.env.X_DATA_DIR
const testRoot = mkdtempSync(path.join(os.tmpdir(), 'x-bot-recovery-test-'))
const dataDir = path.join(testRoot, 'data')
mkdirSync(dataDir)
process.env.X_DATA_DIR = dataDir
process.chdir(testRoot)

const { BotManager } = await import('./bot-manager.mjs')
const { WhatsAppRuntime } = await import('./whatsapp.mjs')
const db = await import('./db.mjs')

const createdTenantIds = []

after(() => {
  for (const tenantId of createdTenantIds) {
    try {
      db.deleteTenant(tenantId)
    } catch {}
  }

  db.default.close()
  process.chdir(originalCwd)
  if (originalDataDir === undefined) delete process.env.X_DATA_DIR
  else process.env.X_DATA_DIR = originalDataDir
  rmSync(testRoot, { recursive: true, force: true })
})

function cleanupTenantsSince(index) {
  for (const tenantId of createdTenantIds.splice(index)) {
    try {
      db.deleteTenant(tenantId)
    } catch {}
  }
}

function makeTenant(status, ownerJid = null) {
  const tenantId = `t_boot_${Math.random().toString(16).slice(2)}`
  createdTenantIds.push(tenantId)

  db.createTenant({
    id: tenantId,
    ownerJid: ownerJid || `owner_${tenantId}@pair`,
    displayName: 'isolated recovery test',
    authFolder: `./auth/x-${tenantId}`,
    notes: 'isolated recovery test'
  })

  if (status === 'approved') db.approveTenant(tenantId, 'test')
  else if (status === 'connected') db.markTenantConnected(tenantId)
  else if (status === 'disconnected') db.markTenantDisconnected(tenantId)
  else if (status === 'denied') db.denyTenant(tenantId)
  else if (status === 'logged_out') db.markTenantLoggedOut(tenantId)
  else if (status === 'stopped') db.markTenantStopped(tenantId)

  return tenantId
}

function patchConnect({ failTenantId = null, calls = [] } = {}) {
  const original = WhatsAppRuntime.prototype.connect

  WhatsAppRuntime.prototype.connect = async function patchedConnect() {
    calls.push(this.tenantId)
    if (this.tenantId === failTenantId) throw new Error('test startup failure')

    this.sock = {
      ws: { isOpen: true },
      async logout() {},
      end() {}
    }
    this.status = 'connected'
  }

  return {
    calls,
    restore() {
      WhatsAppRuntime.prototype.connect = original
    }
  }
}

test('startup recovers eligible tenants and excludes default disconnected tenants', async () => {
  const fixtureStart = createdTenantIds.length
  const approvedId = makeTenant('approved')
  const connectedId = makeTenant('connected')
  const disconnectedId = makeTenant('disconnected')
  const pendingId = makeTenant('pending')
  const deniedId = makeTenant('denied')
  const loggedOutId = makeTenant('logged_out')
  const stoppedId = makeTenant('stopped')
  const placeholderId = makeTenant(
    'disconnected',
    'pending_15551234567_session@pair'
  )
  const { calls, restore } = patchConnect()

  try {
    const manager = new BotManager()
    db.markTenantDisconnected('default')

    assert.equal(await manager.startAll(), 3)
    assert.deepEqual(new Set(calls), new Set([
      approvedId,
      connectedId,
      disconnectedId
    ]))

    assert.equal(manager.has('default'), false)
    assert.equal(manager.has(pendingId), false)
    assert.equal(manager.has(deniedId), false)
    assert.equal(manager.has(loggedOutId), false)
    assert.equal(manager.has(stoppedId), false)
    assert.equal(manager.has(placeholderId), false)

    const defaultRuntime = await manager.start('default')
    assert.equal(manager.get('default'), defaultRuntime)
    assert.equal(await manager.startAll(), 4)
    assert.deepEqual(new Set(calls), new Set([
      approvedId,
      connectedId,
      disconnectedId,
      'default'
    ]))
    assert.equal(calls.length, 4, 'repeated startup does not create duplicate runtimes')
  } finally {
    restore()
    cleanupTenantsSince(fixtureStart)
  }
})

test('failed disconnected startup preserves its tenant record', async () => {
  const fixtureStart = createdTenantIds.length
  const tenantId = makeTenant('disconnected', 'verified-owner@pair')
  const originalTenant = db.getTenant(tenantId)
  const { calls, restore } = patchConnect({ failTenantId: tenantId })

  try {
    const manager = new BotManager()

    assert.equal(await manager.startAll(), 0)
    assert.deepEqual(calls, [tenantId])
    assert.equal(manager.has(tenantId), false)

    const tenantAfterFailure = db.getTenant(tenantId)
    assert.equal(tenantAfterFailure.id, originalTenant.id)
    assert.equal(tenantAfterFailure.owner_jid, originalTenant.owner_jid)
    assert.equal(tenantAfterFailure.status, 'disconnected')
  } finally {
    restore()
    cleanupTenantsSince(fixtureStart)
  }
})

test('pairing identity verifier is installed before runtime connect begins', async () => {
  const fixtureStart = createdTenantIds.length
  const tenantId = makeTenant('approved')
  const original = WhatsAppRuntime.prototype.connect
  const identityVerifier = async () => ({ ok: true })
  let verifierReadyAtConnect = false

  WhatsAppRuntime.prototype.connect = async function patchedConnect() {
    verifierReadyAtConnect = this.identityVerifier === identityVerifier
    this.sock = {
      ws: { isOpen: true },
      async logout() {},
      end() {}
    }
    this.status = 'connected'
  }

  try {
    const manager = new BotManager()
    await manager.start(tenantId, { identityVerifier })
    assert.equal(verifierReadyAtConnect, true)
  } finally {
    WhatsAppRuntime.prototype.connect = original
    cleanupTenantsSince(fixtureStart)
  }
})
