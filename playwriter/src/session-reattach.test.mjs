import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  startTabSession,
  endTabSession,
  canReattach,
  debuggerAttachment,
  recordInitScript,
  recordSetupCommand,
  replaySetup,
} from '../../extension/src/session-reattach.ts'

test('a debugger reply from a replaced attachment cannot enter the new replay inventory', async () => {
  const tabId = 7
  startTabSession(tabId)
  const old = debuggerAttachment(tabId)
  let resolveCommand
  const completion = new Promise((resolve) => {
    resolveCommand = resolve
  }).then(() => {
    recordSetupCommand({ tabId, attachment: old, method: 'Network.enable' })
    recordInitScript({ tabId, attachment: old, params: { source: 'void 0' }, result: { identifier: 'fixture' } })
  })
  assert.equal(canReattach(tabId), true)
  const attachment = debuggerAttachment(tabId)
  recordSetupCommand({ tabId, attachment, method: 'Page.enable' })
  resolveCommand()
  await completion
  const replay = []
  await replaySetup({
    tabId,
    send: async (method) => {
      replay.push(method)
    },
  })
  assert.deepEqual(replay, ['Page.enable'])
  endTabSession(tabId)
})
