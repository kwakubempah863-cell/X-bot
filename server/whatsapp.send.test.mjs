import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const originalCwd = process.cwd()
const originalDataDir = process.env.X_DATA_DIR
const testRoot = mkdtempSync(path.join(os.tmpdir(), 'x-bot-send-test-'))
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

function makeRuntime() {
  const runtime = Object.create(WhatsAppRuntime.prototype)
  const sends = []

  Object.assign(runtime, {
    tenantId: 'send-test',
    status: 'connected',
    _sendTimestamps: new Map(),
    sock: {
      user: { id: '15551234567@s.whatsapp.net' },
      async sendMessage(jid, content, options) {
        sends.push({ jid, content, options })
        return { key: { id: 'sent-message-id' } }
      }
    },
    async throttleSend() {}
  })

  return { runtime, sends }
}

test('safeSendMessage forwards quoted as a send option, not inside content', async () => {
  const { runtime, sends } = makeRuntime()

  const quotedMessage = {
    key: { remoteJid: '120363000000000001@g.us', fromMe: true, id: 'PROMPT-ID' },
    message: { extendedTextMessage: { text: 'the prompt' } }
  }

  const result = await runtime.safeSendMessage(
    '120363000000000001@g.us',
    { text: 'reply' },
    { label: 'manga selection', quoted: quotedMessage }
  )

  assert.equal(result?.key?.id, 'sent-message-id')
  assert.equal(sends.length, 1)

  const { jid, content, options } = sends[0]
  assert.equal(jid, '120363000000000001@g.us')
  assert.equal(content.text, 'reply')
  assert.equal('quoted' in content, false, 'quoted must not be embedded in content')
  assert.equal(options.quoted, quotedMessage, 'quoted must be passed as a send option')
})

test('safeSendMessage omits quoted entirely when none is provided', async () => {
  const { runtime, sends } = makeRuntime()

  await runtime.safeSendMessage('120363000000000002@g.us', { text: 'plain' }, { label: 'plain' })

  assert.equal(sends.length, 1)
  const { content, options } = sends[0]
  assert.equal(content.text, 'plain')
  assert.equal('quoted' in content, false)
  assert.equal('quoted' in options, false)
})