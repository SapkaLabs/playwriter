import { isBackgroundSender } from './sender'
import { encodeChunk, decodeChunk } from './base64'
import { MAX_CHUNK } from 'playwriter/src/tailcat-tunnel/protocol'

// Exactly one worker per background-owned port. Port loss is revocation, never restoration.
let owner: chrome.runtime.Port | null = null
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'playwriter-tailcat') return
  if (!isBackgroundSender(port.sender, chrome.runtime.id, chrome.runtime.getURL('background.js'))) {
    port.disconnect()
    return
  }
  if (owner) {
    port.disconnect()
    return
  }
  owner = port
  const worker = new Worker(new URL('./worker.ts', import.meta.url))
  let keepAlive: ReturnType<typeof setInterval> | undefined
  const release = () => {
    clearInterval(keepAlive)
    worker.terminate()
    if (owner === port) owner = null
  }
  const dispose = () => {
    release()
    port.disconnect()
  }
  port.onDisconnect.addListener(release)
  worker.onerror = () => {
    port.postMessage({ fatal: 'Transport worker lost; sharing revoked' })
    dispose()
  }
  worker.onmessage = ({ data }) => {
    if (data.result instanceof Uint8Array) {
      // Chrome runtime messaging is JSON-only; raw chunks are at most 64 KiB.
      data.result = { base64: encodeChunk(data.result) }
    }
    port.postMessage(data)
  }
  port.onMessage.addListener((data) => {
    if (data === null || typeof data !== 'object') return dispose()
    if (data.action === 'stop') {
      release()
      port.postMessage({ stopped: true })
      port.disconnect()
      return
    }
    // Keep an explicitly granted browser share alive even with zero attached tabs
    // and no settings page. The interval only belongs to this transport owner.
    if (data.action === 'start' && data.keepAlive === true && keepAlive === undefined) {
      keepAlive = setInterval(() => port.postMessage({ heartbeat: true }), 20_000)
    }
    if (import.meta.env.TESTING && data.action === 'testKill') {
      port.postMessage({ fatal: 'Transport worker terminated for test; sharing revoked' })
      dispose()
      return
    }
    if (typeof data.base64 === 'string') {
      if (data.base64.length > Math.ceil(MAX_CHUNK / 3) * 4) {
        dispose()
        return
      }
      try {
        data.bytes = decodeChunk(data.base64)
        if (data.bytes.length > MAX_CHUNK) return dispose()
      } catch {
        return dispose()
      }
      delete data.base64
    }
    worker.postMessage(data, data.bytes ? [data.bytes.buffer] : [])
  })
})
