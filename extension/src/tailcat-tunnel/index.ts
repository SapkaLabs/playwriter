import { encodeChunk, decodeChunk } from './base64'
import { FramedStream, PendingDataBudget, MAX_CHUNK, bridgePayloadBytes } from 'playwriter/src/tailcat-tunnel/protocol'
import type { RemoteTunnelOptions, TunnelConnectionHandlers } from '../remote-tunnel'
import { waitTailcatBarrier, tailcatMapFetch } from './test-controls'
import { fetchDERPMap } from 'playwriter/src/tailcat-tunnel/map'
import { isRecord, configurationError } from 'playwriter/src/tailcat-tunnel/config'
import type { DescriptorV2 } from 'playwriter/src/tailcat-tunnel/descriptor'

export class TailcatTunnel {
  url = ''
  private readonly frames: Array<Record<string, unknown>> = []
  private readonly socketEvents: Array<Record<string, unknown>> = []
  get trace(): Array<Record<string, unknown>> {
    return [...this.socketEvents, ...this.frames]
  }
  private record(event: Record<string, unknown>): void {
    const events = String(event.stage).startsWith('derp-') ? this.socketEvents : this.frames
    events.push(event)
    if (events.length > (events === this.socketEvents ? 128 : 512)) events.shift()
  }
  test(action: string, data: Record<string, unknown> = {}): Promise<any> {
    if (!import.meta.env.TESTING) return Promise.reject(new Error('Test controls are unavailable'))
    if (action === 'dispose') this.closeGeneration(this.generation)
    return this.request(action === 'cut' ? 'testCut' : action === 'workerLoss' ? 'testKill' : 'testDispose', data)
  }
  private port: chrome.runtime.Port | null = null
  private closed = false
  private serial = 0
  private pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  private stream: FramedStream | null = null
  private startup: ReturnType<typeof setTimeout> | undefined
  private handlers: TunnelConnectionHandlers | null = null
  private generation = 0
  private abort = new AbortController()
  private descriptor: DescriptorV2 | null = null
  private relayAvailable?: boolean
  get relayDisconnected(): boolean {
    return this.relayAvailable === false
  }
  private resolveDisposed!: () => void
  private rejectDisposed!: (error: Error) => void
  readonly disposed = new Promise<void>((resolve, reject) => {
    this.resolveDisposed = resolve
    this.rejectDisposed = reject
  })

  constructor(
    private options: RemoteTunnelOptions & {
      derpMapURL: string
      keepAlive: boolean
      deadline?: number
      ensureOffscreen(): Promise<void>
      onDescriptor(): void
      onFatal(reason: string): void
    },
  ) {
    void this.disposed.catch(() => {})
  }

  start(): void {
    void this.open().catch((error) => {
      if (!this.closed) this.options.onFatal(configurationError(error) + '; sharing stopped')
    })
  }

  private async open(): Promise<void> {
    this.startup = setTimeout(
      () => this.options.onFatal('STARTUP_TIMEOUT: sharing stopped'),
      Math.max(1, (this.options.deadline ?? Date.now() + 60_000) - Date.now()),
    )
    if (import.meta.env.TESTING) await waitTailcatBarrier('startup-before-listen')
    if (this.closed) return
    const configuration = await fetchDERPMap(this.options.derpMapURL, {
      signal: this.abort.signal,
      fetch: import.meta.env.TESTING ? tailcatMapFetch : undefined,
    })
    if (this.closed) return
    await this.options.ensureOffscreen()
    if (this.closed) return
    const port = chrome.runtime.connect({ name: 'playwriter-tailcat' })
    this.port = port
    port.onDisconnect.addListener(() => {
      this.resolveDisposed()
      if (!this.closed) this.options.onFatal('TRANSPORT_UNAVAILABLE: Transport owner lost; sharing stopped')
    })
    port.onMessage.addListener((data: unknown) => {
      if (!isRecord(data)) return this.options.onFatal('Invalid transport message')
      if (data.stopped === true) {
        this.resolveDisposed()
        return
      }
      if (this.closed) return
      if (data.heartbeat) return
      if (typeof data.relayAvailable === 'boolean') {
        this.relayAvailable = data.relayAvailable
        if (this.relayAvailable && this.descriptor) {
          clearTimeout(this.startup)
          this.options.onStatusChange('online')
        } else if (!this.relayAvailable)
          this.options.onStatusChange('error', 'Selected relay unavailable; retrying this region only')
        return
      }
      if (import.meta.env.TESTING && isRecord(data.trace)) {
        this.record(data.trace)
        return
      }
      if (data.fatal) {
        this.options.onFatal('TRANSPORT_UNAVAILABLE: Transport runtime lost; sharing stopped')
        return
      }
      if (
        typeof data.connected === 'number' &&
        Number.isSafeInteger(data.connected) &&
        data.connected > this.generation
      ) {
        void this.accept(data.connected)
        return
      }
      if (typeof data.id !== 'number' || !Number.isSafeInteger(data.id))
        return this.options.onFatal('Invalid transport response')
      const request = this.pending.get(data.id)
      if (!request) return
      this.pending.delete(data.id)
      if (data.error) request.reject(new Error('Transport request failed'))
      else request.resolve(data.result)
    })
    const result = await this.request('start', {
      configuration,
      keepAlive: this.options.keepAlive,
    })
    if (this.closed) return
    if (!isRecord(result) || typeof result.addr !== 'string' || !/^tc[A-Za-z0-9_-]{20,8192}$/.test(result.addr))
      throw new Error('Invalid listener response')
    const addr = result.addr
    this.descriptor = {
      v: 2,
      transport: 'playwriter-tailcat',
      addr,
      port: 1,
      shareId: this.options.tunnelId,
      derpMapURL: configuration.derpMapURL,
      derpMapSha256: configuration.derpMapSha256,
      regionId: configuration.regionId,
    }
    this.url = JSON.stringify(this.descriptor)
    this.options.onDescriptor()
    if (import.meta.env.TESTING) await waitTailcatBarrier('startup-after-descriptor')
    if (this.closed) return
    if (this.relayAvailable) {
      clearTimeout(this.startup)
      this.options.onStatusChange('online')
    }
  }

  private request(action: string, data: Record<string, unknown> = {}): Promise<unknown> {
    if (this.closed || !this.port) return Promise.reject(new Error('Sharing revoked'))
    return new Promise((resolve, reject) => {
      const id = ++this.serial
      this.pending.set(id, { resolve, reject })
      this.port!.postMessage({ id, action, ...data })
    })
  }

  private async accept(generation: number): Promise<void> {
    if (this.closed || this.stream) return
    this.generation = generation
    const budget = new PendingDataBudget()
    const stream = new FramedStream({
      budget,
      onFrame: (frame) => {
        if (import.meta.env.TESTING) this.record({ stage: 'browser-frame', generation, at: Date.now(), ...frame })
      },
      write: async (bytes) => {
        if (import.meta.env.TESTING)
          this.record({ stage: 'browser-pipe-write', generation, bytes: bytes.length, at: Date.now() })
        await this.request('write', {
          generation,
          base64: encodeChunk(bytes),
        })
        if (import.meta.env.TESTING && bytes.length === MAX_CHUNK) await waitTailcatBarrier('transfer')
      },
      onMessage: async (_bytes, envelope, takePayload) => {
        if (this.closed || this.stream !== stream) return
        const release = takePayload()
        try {
          const dispatched = this.handlers?.onMessage(envelope)
          void Promise.resolve(dispatched)
            .finally(release)
            .catch(() => this.closeGeneration(generation))
        } catch (error) {
          release()
          throw error
        }
      },
      onError: () => {
        this.closeGeneration(generation)
      },
    })
    this.stream = stream
    void (async () => {
      try {
        while (!this.closed && this.stream === stream) {
          // One read is outstanding. Cover the worker chunk, offscreen encoding,
          // JSON-port copies and background decoding before asking for any bytes.
          const releaseRead = budget.reserve(bridgePayloadBytes(MAX_CHUNK))
          let bytes: Uint8Array
          try {
            const result = await this.request('read', { generation })
            if (result === null) {
              stream.end()
              break
            }
            if (
              !isRecord(result) ||
              typeof result.base64 !== 'string' ||
              result.base64.length > Math.ceil(MAX_CHUNK / 3) * 4
            )
              throw new Error('Invalid bridge read')
            bytes = decodeChunk(result.base64)
            if (bytes.length > MAX_CHUNK) throw new Error('Bridge chunk limit exceeded')
          } finally {
            releaseRead()
          }
          if (import.meta.env.TESTING)
            this.record({ stage: 'browser-pipe-read', generation, bytes: bytes.length, at: Date.now() })
          await stream.receive(bytes)
        }
      } catch {
        this.closeGeneration(generation)
      }
    })()
    if (import.meta.env.TESTING) await waitTailcatBarrier('preface')
    if (this.closed || this.stream !== stream) return
    await stream.start()
    try {
      await stream.ready
    } catch {
      return
    }
    if (this.closed || this.stream !== stream) return
    this.handlers = this.options.onConnectionOpen({
      id: String(generation),
      send: (message) => {
        if (message.method === 'hello' && this.descriptor && isRecord(message.params)) {
          const { shareId, derpMapURL, derpMapSha256, regionId } = this.descriptor
          message = {
            ...message,
            params: {
              ...message.params,
              tailcatSession: {
                descriptorVersion: 2,
                shareId,
                derpMapURL,
                derpMapSha256,
                regionId,
                connectionGeneration: generation,
              },
            },
          }
        }
        void stream.sendEnvelope(message).catch(() => this.closeGeneration(generation))
      },
      canSendScreencastFrame: () => true,
      close: () => this.closeGeneration(generation),
    })
    if (!this.handlers) this.closeGeneration(generation)
  }

  private closeGeneration(generation: number): void {
    if (generation !== this.generation || !this.stream) return
    this.stream.close()
    this.stream = null
    this.handlers?.onClose()
    this.handlers = null
    void this.request('closeConnection', { generation }).catch(() => {})
    this.options.onStatusChange('error', 'Disconnected; reconnect manually')
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.abort.abort()
    clearTimeout(this.startup)
    this.stream?.close()
    this.handlers?.onClose()
    this.handlers = null
    for (const request of this.pending.values()) request.reject(new Error('Sharing revoked'))
    this.pending.clear()
    const port = this.port
    if (port) {
      const timer = setTimeout(
        () => this.rejectDisposed(new Error('Transport cleanup failed; reload the extension')),
        3000,
      )
      void this.disposed
        .finally(() => {
          clearTimeout(timer)
          port.disconnect()
        })
        .catch(() => {})
      try {
        port.postMessage({ action: 'stop' })
      } catch {
        this.resolveDisposed()
      }
    } else this.resolveDisposed()
    this.port = null
    this.url = ''
    this.descriptor = null
  }
}
