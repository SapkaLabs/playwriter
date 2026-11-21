import { test } from 'vitest'
import assert from 'node:assert/strict'
import { encodeChunk, decodeChunk } from '../../extension/src/tailcat-tunnel/base64.ts'
import { isBackgroundSender } from '../../extension/src/tailcat-tunnel/sender.ts'

test('only the registered background worker may own the bridge', () => {
  const id = 'fixture'
  const url = 'chrome-extension://fixture/background.js'
  const allowed = (sender) => isBackgroundSender(sender, id, url)
  assert.equal(allowed({ id, url }), true)
  for (const sender of [
    undefined,
    {},
    { id, url, tab: {} },
    { id, url, frameId: 0 },
    { id, url: url + '?other' },
    { id: 'other', url },
  ]) {
    assert.equal(allowed(sender), false)
  }
})

test('round-trips a full bridge chunk without native browser base64 methods', () => {
  const bytes = Uint8Array.from({ length: 65536 }, (_, i) => i % 256)
  const expected = Buffer.from(bytes).toString('base64')
  Object.defineProperty(bytes, 'toBase64', { value: undefined })
  const native = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64')
  Object.defineProperty(Uint8Array, 'fromBase64', { configurable: true, value: undefined })
  try {
    assert.equal(encodeChunk(bytes), expected)
    assert.deepEqual([...decodeChunk(expected)], [...bytes])
  } finally {
    if (native) Object.defineProperty(Uint8Array, 'fromBase64', native)
    else Reflect.deleteProperty(Uint8Array, 'fromBase64')
  }
})
