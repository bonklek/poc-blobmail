import assert from 'node:assert/strict'
import test from 'node:test'
import { Window } from 'happy-dom'
import { deriveIdentity, verifyEntry } from '../src/protocol/index.js'
import { createContactCode, createIdentityVault } from '../src/identity/index.js'
import { hexToBytes } from '../src/transport/index.js'
import { startMvpClient } from '../src/mvp/main.js'

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for client state')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('included send remains confirmed when local encrypted history cannot be saved', async () => {
  const window = new Window({ url: 'http://127.0.0.1:5173/' })
  const savedDocument = globalThis.document
  const savedFetch = globalThis.fetch
  globalThis.document = window.document
  const root = window.document.createElement('div')
  window.document.body.append(root)
  const passphrase = 'synthetic test passphrase'
  const created = await createIdentityVault(passphrase)
  const items = new Map([['blobmail.mvp.v1.encrypted-vault', created.envelope]])
  let failWrites = false
  let submissions = 0
  const transactionHash = `0x${'55'.repeat(32)}`
  try {
    globalThis.fetch = async (url, options) => {
      assert.equal(new URL(url).pathname, '/v1/messages')
      assert.equal(options.method, 'POST')
      submissions += 1
      const entry = await verifyEntry(hexToBytes(JSON.parse(options.body).entryHex))
      return new Response(JSON.stringify({
        schema: 'blobmail.batcher-job.v1', id: entry.entryId, entryId: entry.entryId,
        status: 'included', transactionHash, batchId: '66'.repeat(32),
      }))
    }
    const storage = {
      getItem: (key) => items.get(key) ?? null,
      setItem: (key, value) => {
        if (failWrites) throw new Error('synthetic quota failure')
        items.set(key, value)
      },
    }
    const client = startMvpClient({ root, storage })
    root.querySelector('[data-passphrase]').value = passphrase
    root.querySelector('[data-action="auth"]').click()
    await waitFor(() => client.getSession())
    const recipient = await deriveIdentity(new Uint8Array(32).fill(23))
    root.querySelector('[data-recipient]').value = await createContactCode(recipient.publicKeyBytes)
    root.querySelector('[data-message]').value = 'synthetic message'
    failWrites = true
    root.querySelector('[data-action="send"]').click()
    const result = root.querySelector('[data-send-result]')
    await waitFor(() => /history.*not.*saved/i.test(result.textContent) || result.textContent.includes('synthetic quota failure'))
    assert.match(result.textContent, new RegExp(transactionHash))
    assert.match(result.textContent, /history.*not.*saved/i)
    assert.equal(root.querySelector('[data-message]').value, '')
    assert.equal(submissions, 1)
    assert.equal(items.get('blobmail.mvp.v1.encrypted-vault'), created.envelope)
  } finally {
    globalThis.document = savedDocument
    globalThis.fetch = savedFetch
    await window.happyDOM.abort()
  }
})

test('an in-flight send records the submitted text and leaves a newer draft intact', async () => {
  const window = new Window({ url: 'http://127.0.0.1:5173/' })
  const savedDocument = globalThis.document
  const savedFetch = globalThis.fetch
  globalThis.document = window.document
  const root = window.document.createElement('div')
  window.document.body.append(root)
  const passphrase = 'synthetic test passphrase'
  const created = await createIdentityVault(passphrase)
  window.localStorage.setItem('blobmail.mvp.v1.encrypted-vault', created.envelope)
  const recipient = await deriveIdentity(new Uint8Array(32).fill(24))
  const contact = await createContactCode(recipient.publicKeyBytes)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let submitted = false
  try {
    globalThis.fetch = async (_url, options) => {
      const entry = await verifyEntry(hexToBytes(JSON.parse(options.body).entryHex))
      submitted = true
      await gate
      return new Response(JSON.stringify({
        schema: 'blobmail.batcher-job.v1', id: entry.entryId, entryId: entry.entryId,
        status: 'included', transactionHash: `0x${'77'.repeat(32)}`, batchId: '88'.repeat(32),
      }))
    }
    const client = startMvpClient({ root, storage: window.localStorage })
    root.querySelector('[data-passphrase]').value = passphrase
    root.querySelector('[data-action="auth"]').click()
    await waitFor(() => client.getSession())
    root.querySelector('[data-recipient]').value = contact
    root.querySelector('[data-message]').value = 'original submitted text'
    root.querySelector('[data-action="send"]').click()
    await waitFor(() => submitted)
    root.querySelector('[data-recipient]').value = 'next.eth'
    root.querySelector('[data-message]').value = 'new draft text'
    release()
    await waitFor(() => window.localStorage.getItem('blobmail.mvp.v1.encrypted-vault') !== created.envelope)
    const outbox = client.getSession().getVault().mailbox.outbox
    assert.equal(outbox[0].body, 'original submitted text')
    assert.equal(outbox[0].recipient, contact)
    assert.equal(root.querySelector('[data-message]').value, 'new draft text')
    assert.equal(root.querySelector('[data-recipient]').value, 'next.eth')
  } finally {
    release()
    globalThis.document = savedDocument
    globalThis.fetch = savedFetch
    await window.happyDOM.abort()
  }
})
