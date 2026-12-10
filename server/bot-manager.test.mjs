/* -------------------------------------------------------------------------- */
/* X: BOT MANAGER LIFECYCLE                                                   */
/*                                                                            */
/* Regression tests for the start/stop race: a runtime that is being         */
/* removed while `connect()` is still awaiting must never finish connecting   */
/* and stay alive as an untracked socket.                                     */
/* -------------------------------------------------------------------------- */

import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import { BotManager } from './bot-manager.mjs'
import { WhatsAppRuntime } from './whatsapp.mjs'
import { createTenant, deleteTenant } from './db.mjs'

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

function makeTenant() {
  const tenantId = `t_lifecycle_${randomBytes(4).toString('hex')}`

  createTenant({
    id: tenantId,
    ownerJid: `lifecycle_${tenantId}@pair`,
    displayName: 'lifecycle test',
    authFolder: `./auth/x-${tenantId}`,
    notes: 'lifecycle test'
  })

  return tenantId
}

/*
 * Replaces connect() with a controllable one: it parks until the test releases
 * it and only then installs a socket, exactly like a slow connection.
 */
function patchConnect() {
  const original = WhatsAppRuntime.prototype.connect
  const control = { release: null, sockets: [] }

  WhatsAppRuntime.prototype.connect = async function patchedConnect() {
    await new Promise((resolve) => { control.release = resolve })

    const sock = {
      ended: false,
      loggedOut: false,
      end() { this.ended = true },
      async logout() { this.loggedOut = true }
    }

    this.sock = sock
    control.sockets.push(sock)
    this.status = 'connected'
  }

  return {
    control,
    restore() {
      WhatsAppRuntime.prototype.connect = original
    }
  }
}

test('stopping while connect() is in flight leaves no live socket', async (t) => {
  let tenantId = null

  try {
    tenantId = makeTenant()
  } catch (error) {
    t.skip(`database unavailable: ${error?.message || error}`)
    return
  }

  const { control, restore } = patchConnect()

  try {
    const manager = new BotManager()
    const starting = manager.start(tenantId)

    await wait(20)
    assert.equal(manager.has(tenantId), true, 'runtime is tracked while connecting')

    /* stop() begins while connect() is still awaiting */
    const stopping = manager.stop(tenantId)

    await wait(10)
    control.release()
    control.release = null

    await starting
    await stopping

    assert.equal(manager.has(tenantId), false, 'runtime is no longer tracked')
    assert.equal(control.sockets.length, 1, 'connect() did install a socket')
    assert.equal(control.sockets[0].ended, true, 'that socket was torn down')
    assert.equal(control.sockets[0].loggedOut, true, 'stop logged out normally')
    assert.equal(manager.starting.size, 0, 'no in-flight start is left behind')
  } finally {
    restore()
    try { deleteTenant(tenantId) } catch {}
  }
})

test('a runtime removed mid-connect cannot finish connecting', async (t) => {
  let tenantId = null

  try {
    tenantId = makeTenant()
  } catch (error) {
    t.skip(`database unavailable: ${error?.message || error}`)
    return
  }

  const { control, restore } = patchConnect()

  try {
    const manager = new BotManager()
    const starting = manager.start(tenantId)

    await wait(20)

    /* simulate removal that happens without going through stop() */
    manager.runtimes.delete(tenantId)

    control.release()
    control.release = null

    await assert.rejects(starting, /cancelled/, 'a cancelled start reports the cancellation')

    assert.equal(control.sockets.length, 1)
    assert.equal(control.sockets[0].ended, true, 'the late socket is ended, not left running')
    assert.equal(control.sockets[0].loggedOut, false, 'cancellation never unlinks the device')
    assert.equal(manager.has(tenantId), false)
    assert.equal(manager.starting.size, 0)
  } finally {
    restore()
    try { deleteTenant(tenantId) } catch {}
  }
})
