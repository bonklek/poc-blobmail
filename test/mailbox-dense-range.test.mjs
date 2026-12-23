import assert from 'node:assert/strict'
import test from 'node:test'

import { encodeAbiParameters, encodeEventTopics, getAddress } from 'viem'
import { deriveIdentity, encryptText, packBatch } from '../src/protocol/index.js'
import { refreshMailbox } from '../src/mailbox/index.js'
import { BLOBMAIL_CONTENT_TAG, BSS_ABI, SEPOLIA_BSS_CONTRACT } from '../src/segments/index.js'

const quantity = (number) => `0x${number.toString(16)}`
const hash = (number) => `0x${number.toString(16).padStart(64, '0')}`
const versionedHash = `0x01${'33'.repeat(31)}`

function log(blockNumber, index) {
  return {
    address: SEPOLIA_BSS_CONTRACT,
    topics: encodeEventTopics({
      abi: BSS_ABI,
      eventName: 'BlobSegmentDeclared',
      args: {
        versionedHash,
        declarer: getAddress(`0x${'44'.repeat(20)}`),
        startFE: 3,
        endFE: 25,
        contentTag: BLOBMAIL_CONTENT_TAG,
      },
    }),
    data: encodeAbiParameters([{ type: 'uint16' }, { type: 'uint16' }], [3, 25]),
    transactionHash: hash(10_000 + index),
    blockHash: hash(blockNumber),
    blockNumber: quantity(blockNumber),
    logIndex: quantity(index),
    removed: false,
  }
}

function modeledRpc(logs, ranges, head = 2100) {
  return async (method, params) => {
    if (method === 'eth_chainId') return '0xaa36a7'
    if (method === 'eth_blockNumber') return quantity(head)
    if (method === 'eth_getBlockByNumber') {
      return { number: params[0], hash: hash(Number(params[0])) }
    }
    if (method === 'eth_getLogs') {
      const from = Number(params[0].fromBlock)
      const to = Number(params[0].toBlock)
      ranges.push([from, to])
      return logs.filter((item) => Number(item.blockNumber) >= from && Number(item.blockNumber) <= to)
    }
    throw new Error('unexpected RPC')
  }
}

test('a dense mailbox range advances through a verified prefix instead of stalling', async () => {
  const identity = await deriveIdentity(new Uint8Array(32).fill(8))
  const entry = await encryptText({ text: 'synthetic message', recipientIdentity: identity, ephemeralSeed: new Uint8Array(32).fill(10) })
  const batch = await packBatch([entry.entryBytes])
  const logs = Array.from({ length: 20 }, (_, i) => log(100 + i * 100, i))
  const ranges = []
  const replayed = []
  const replay = async ({ txHash }) => {
    const item = logs.find((row) => row.transactionHash === txHash)
    replayed.push(txHash)
    return {
      provenance: { transactionHash: txHash, blockNumber: Number(item.blockNumber), blockHash: item.blockHash },
      batchId: batch.batchId, payload: batch.batchBytes, evidence: [{ state: 'KZG_PROOF_VERIFIED' }],
    }
  }
  const params = { identity, requestRpc: modeledRpc(logs, ranges), replay }
  const first = await refreshMailbox({ ...params, fromBlock: 100 })
  assert.equal(first.discovery.scanned.fromBlock, 100)
  assert.ok(first.batches.length > 0 && first.batches.length <= 16)
  assert.equal(first.messages[0].body, 'synthetic message')
  assert.equal(first.cursor.nextBlock, first.discovery.scanned.toBlock + 1)
  assert.equal(first.cursor.anchor.blockHash, hash(first.discovery.scanned.toBlock))
  const second = await refreshMailbox({
    ...params,
    fromBlock: first.cursor.nextBlock, anchor: first.cursor.anchor,
    existingEntryIds: first.messages.map(({ entryId }) => entryId),
  })
  assert.equal(second.cursor.nextBlock, 2099)
  assert.equal(second.messages.length, 0)
  assert.deepEqual(replayed, logs.map(({ transactionHash }) => transactionHash))
  assert.ok(ranges.length <= 12)
})

test('a range above the provider-log cap is reduced without replaying the discarded range', async () => {
  const identity = await deriveIdentity(new Uint8Array(32).fill(8))
  const logs = Array.from({ length: 257 }, (_, i) => log(100 + i * 7, i))
  const ranges = []
  const result = await refreshMailbox({
    identity, fromBlock: 100, requestRpc: modeledRpc(logs, ranges),
    replay: async () => { throw Object.assign(new Error('must not escape proof failure'), { code: 'INVALID_KZG_PROOF' }) },
  }).catch((error) => error)
  assert.equal(result.code, 'INVALID_KZG_PROOF')
  assert.ok(ranges.length > 1 && ranges.length <= 12)
  assert.ok(ranges.at(-1)[1] < ranges[0][1])
})

test('single-block overflow fails explicitly and without replay', async () => {
  const identity = await deriveIdentity(new Uint8Array(32).fill(8))
  const ranges = []
  const logs = Array.from({ length: 17 }, (_, i) => log(100, i))
  await assert.rejects(() => refreshMailbox({
    identity, fromBlock: 100, requestRpc: modeledRpc(logs, ranges),
    replay: async () => assert.fail('oversize block must not be replayed'),
  }), { code: 'DECLARATION_LIMIT_EXCEEDED' })
  assert.ok(ranges.length <= 12)
})

test('malformed logs are not treated as range pressure', async () => {
  const identity = await deriveIdentity(new Uint8Array(32).fill(8))
  const request = modeledRpc([], [])
  let logCalls = 0
  await assert.rejects(() => refreshMailbox({
    identity, fromBlock: 100,
    requestRpc: async (method, params) => {
      if (method === 'eth_getLogs') { logCalls += 1; return null }
      return request(method, params)
    },
    replay: async () => assert.fail('bad response must not be replayed'),
  }), { code: 'INVALID_RPC_RESPONSE' })
  assert.equal(logCalls, 1)
})
