import { JSONParser, TokenType } from '@streamparser/json'

/** PWTC1 framing shared by the browser worker and controller. No hosted envelope. */
export const PUBLIC_DERP_MAP = 'https://tailcat.dev/derpmap.json'
export const MAX_RECORD = 16 * 1024 * 1024
export const MAX_PENDING = 32 * 1024 * 1024
export const MAX_CHUNK = 64 * 1024
const PREFACE = new Uint8Array([80, 87, 84, 67, 49, 10])
const encoder = new TextEncoder()
/**
 * Counts application payloads held by the serializer, its queued writes and
 * bridge staging. JS engine object overhead, parser scratch space, the external
 * caller and OS/socket buffers are measured separately from this quota.
 */
export class PendingDataBudget {
  private used = 0
  highWaterBytes = 0
  hold() {
    let size = 0
    const resize = (bytes: number) => {
      const total = this.used - size + bytes
      if (!Number.isSafeInteger(bytes) || bytes < 0 || total > MAX_PENDING)
        throw new Error('Pending data exceeds 32 MiB')
      this.used = total
      size = bytes
      this.highWaterBytes = Math.max(this.highWaterBytes, total)
    }
    return { resize, release: () => resize(0) }
  }

  reserve(bytes: number): () => void {
    const charge = this.hold()
    charge.resize(bytes)
    return charge.release
  }
}

// Covers raw chunks, base64 messages on both sides of a Chrome JSON port,
// and temporary strings used by browsers without the native base64 methods.
export function bridgePayloadBytes(bytes: number): number {
  return 8 * bytes + 16
}

export function utf8Length(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.codePointAt(i)!
    bytes += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4
    if (code > 65535) i++
  }
  return bytes
}
// CDP supplies plain JSON values. Write their wire representation directly
// into charged pages. A wide result string never creates a whole JSON copy.
function encodeEnvelope(value: Record<string, unknown>, budget: PendingDataBudget) {
  const parts: Uint8Array[] = []
  const charge = budget.hold()
  const ancestors = new Set<object>()
  let capacity = 0
  let length = 0
  let page: Uint8Array | undefined
  let used = 0

  function append(text: string) {
    let offset = 0
    while (offset < text.length) {
      if (!page || page.length - used < 4) {
        if (page) parts.push(page.subarray(0, used))
        const size = Math.min(MAX_CHUNK, Math.max(256, page ? page.length * 2 : text.length))
        charge.resize(capacity + size)
        capacity += size
        page = new Uint8Array(size)
        used = 0
      }
      const { read, written } = encoder.encodeInto(text.slice(offset), page.subarray(used))
      used += written
      length += written
      if (length > MAX_RECORD) throw new Error('Record length outside 1..16777216')
      offset += read
    }
  }

  function string(text: string) {
    append('"')
    for (let start = 0; start < text.length; ) {
      let end = Math.min(start + 4096, text.length)
      const last = text.charCodeAt(end - 1)
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--
      // Slice, JSON escape expansion (up to six ASCII units per unit),
      // stripped quotes and encoder suffix all fit in this staging charge.
      const release = budget.reserve(36 * (end - start) + 16)
      try {
        append(JSON.stringify(text.slice(start, end)).slice(1, -1))
      } finally {
        release()
      }
      start = end
    }
    append('"')
  }

  function visit(item: unknown) {
    if (typeof item === 'string') return string(item)
    if (!item || typeof item !== 'object') return append(JSON.stringify(item) ?? 'null')
    if (ancestors.has(item)) throw new Error('Cyclic extension record')
    ancestors.add(item)
    if (Array.isArray(item)) {
      append('[')
      for (let i = 0; i < item.length; i++) {
        if (i) append(',')
        visit(item[i])
      }
      append(']')
    } else {
      append('{')
      let first = true
      for (const key in item) {
        if (!Object.hasOwn(item, key)) continue
        const child: unknown = Reflect.get(item, key)
        if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue
        if (!first) append(',')
        first = false
        string(key)
        append(':')
        visit(child)
      }
      append('}')
    }
    ancestors.delete(item)
  }
  try {
    visit(value)
    if (page) parts.push(page.subarray(0, used))
    return { parts, length, release: charge.release }
  } catch (error) {
    charge.release()
    throw error
  }
}

function* wireChunks(parts: Uint8Array[], length: number, budget: PendingDataBudget): Generator<Uint8Array> {
  if (parts.length === 1) {
    const [packet] = parts
    for (let i = 0; i < packet.length; i += MAX_CHUNK) yield packet.subarray(i, i + MAX_CHUNK)
    return
  }
  // Pack the growing serializer pages into full bridge messages. Each yield
  // waits for its port acknowledgment before the same scratch space is reused.
  const size = Math.min(length, MAX_CHUNK)
  const release = budget.reserve(size)
  try {
    const scratch = new Uint8Array(size)
    let used = 0
    for (const part of parts) {
      for (let offset = 0; offset < part.length; ) {
        const n = Math.min(size - used, part.length - offset)
        scratch.set(part.subarray(offset, offset + n), used)
        used += n
        offset += n
        if (used === size) {
          yield scratch
          used = 0
        }
      }
    }
    if (used) yield scratch.subarray(0, used)
  } finally {
    release()
  }
}

export type FrameMetadata = {
  direction: 'read' | 'write'
  id?: number
  method?: string
  cdpMethod?: string
  bytes: number
}
function metadata(message: Record<string, unknown>, bytes: number, direction: 'read' | 'write'): FrameMetadata {
  const cdpMethod = object(message.params) ? message.params.method : undefined
  return {
    direction,
    bytes,
    id: typeof message.id === 'number' ? message.id : undefined,
    method: typeof message.method === 'string' ? message.method : undefined,
    cdpMethod:
      typeof cdpMethod === 'string' &&
      cdpMethod.length <= 128 &&
      /^(Target|Page|Runtime|DOM|Network|Input|Browser|Emulation|Storage|CSS|Debugger|Log|Accessibility)\.[A-Za-z]+$/.test(
        cdpMethod,
      )
        ? cdpMethod
        : undefined,
  }
}
const METHODS = new Set([
  'forwardCDPCommand',
  'forwardCDPEvent',
  'hello',
  'ready',
  'ping',
  'pong',
  'log',
  'createInitialTab',
  'updateTabGroup',
  'closeTabsForKey',
  'ghost-browser',
  'setRecorderState',
  'getTabs',
  'switchToTab',
  'disconnectTab',
])

type RecordEnvelope = Record<string, unknown>

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const decodedStringChunk = 4096
const wireDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const emptyJSONString = new Uint8Array([34, 34])

// A BOM inside a property name or value is data. Decode complete UTF-8 and
// escape sequences in bounded pieces. Native JSON.parse handles escaped UTF-16
// code units, including lone surrogates, with ordinary JavaScript semantics.
function readWireString(bytes: Uint8Array, start: number) {
  let result = ''
  let part = start + 1
  let escaped = false
  for (let i = part; i < bytes.length; ) {
    const byte = bytes[i]
    if (byte === 34 || i - part >= decodedStringChunk) {
      const text = wireDecoder.decode(bytes.subarray(part, i))
      result += escaped ? JSON.parse('"' + text + '"') : text
      if (byte === 34) return { value: result, next: i + 1 }
      part = i
      escaped = false
    }
    if (byte < 32) throw new Error('Invalid JSON string')
    if (byte === 92) {
      escaped = true
      i += bytes[i + 1] === 117 ? 6 : 2
    } else {
      i += byte < 128 ? 1 : byte < 224 ? 2 : byte < 240 ? 3 : 4
    }
  }
  throw new Error('Unterminated JSON string')
}

function parseWire(bytes: Uint8Array): unknown {
  const parser = new JSONParser({ paths: ['$'], numberBufferSize: 4096 })
  let value: unknown
  let stringValue = ''
  parser.onValue = (root) => {
    value = root.value
  }
  parser.onToken = (token) => {
    if (token.token === TokenType.STRING) token.value = stringValue
  }
  try {
    // The structural parser sees an empty string token at each original string
    // position. Substitute its decoded value before the parser stores the token.
    for (let offset = 0; offset < bytes.length; ) {
      const quote = bytes.indexOf(34, offset)
      const end = quote < 0 ? bytes.length : quote
      while (offset < end) {
        const next = Math.min(offset + MAX_CHUNK, end)
        parser.write(bytes.subarray(offset, next))
        offset = next
      }
      if (quote < 0) break
      const string = readWireString(bytes, quote)
      stringValue = string.value
      parser.write(emptyJSONString)
      stringValue = ''
      offset = string.next
    }
    if (!parser.isEnded) parser.end()
  } catch {
    throw new Error('Invalid extension JSON or encoded UTF-8')
  }
  return value
}

function validateFrame(
  message: unknown,
  bytes: number,
  direction: FrameMetadata['direction'],
): { frame: FrameMetadata; message: RecordEnvelope } {
  const strings = (value: Record<string, unknown>, keys: string[]) => {
    if (keys.some((key) => value[key] !== undefined && typeof value[key] !== 'string'))
      throw new Error('Invalid extension string field')
  }
  if (!object(message)) throw new Error('Invalid extension record')
  if (message.method !== undefined) {
    if (typeof message.method !== 'string' || !METHODS.has(message.method))
      throw new Error('Unsupported extension method')
    const notification = ['forwardCDPEvent', 'hello', 'ready', 'ping', 'pong', 'log', 'setRecorderState'].includes(
      message.method,
    )
    if (notification ? message.id !== undefined : !Number.isSafeInteger(message.id))
      throw new Error('Invalid extension request id')
    if (message.params !== undefined && !object(message.params)) {
      throw new Error('Invalid extension parameters')
    }
    const sourceParams = message.params
    const params = sourceParams ?? {}
    const required = (...keys: string[]) => {
      if (!sourceParams || keys.some((key) => params[key] === undefined))
        throw new Error('Missing extension parameters')
    }
    switch (message.method) {
      case 'forwardCDPCommand':
      case 'forwardCDPEvent':
        required('method')
        strings(params, ['method', 'sessionId', 'source', 'tabGroup', 'tabGroupKey', 'tabGroupColor', 'ownerKey'])
        if (
          typeof params.method !== 'string' ||
          !/^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/.test(params.method) ||
          (params.params !== undefined && !object(params.params))
        )
          throw new Error('Invalid CDP envelope')
        break
      case 'hello':
        required()
        strings(params, ['browser', 'email', 'id', 'installId', 'version'])
        if (params.remote !== undefined && typeof params.remote !== 'boolean')
          throw new Error('Invalid hello remote field')
        if (
          params.capabilities !== undefined &&
          (!Array.isArray(params.capabilities) ||
            params.capabilities.some((value: unknown) => typeof value !== 'string'))
        )
          throw new Error('Invalid hello capabilities')
        break
      case 'log':
        required('level', 'args')
        if (
          typeof params.level !== 'string' ||
          !['log', 'debug', 'info', 'warn', 'error'].includes(params.level) ||
          !Array.isArray(params.args) ||
          params.args.some((value: unknown) => typeof value !== 'string')
        )
          throw new Error('Invalid extension log')
        break
      case 'setRecorderState':
        required('recording')
        if (typeof params.recording !== 'boolean') throw new Error('Invalid recorder state')
        break
      case 'updateTabGroup':
        required('from', 'to')
        strings(params, ['from', 'to', 'key', 'color'])
        break
      case 'closeTabsForKey':
        required('key')
        strings(params, ['key'])
        break
      case 'createInitialTab':
        if (params) strings(params, ['tabGroup', 'tabGroupKey', 'tabGroupColor'])
        break
      case 'ghost-browser':
        required('namespace', 'method', 'args')
        if (
          typeof params.namespace !== 'string' ||
          !['ghostPublicAPI', 'ghostProxies', 'projects'].includes(params.namespace) ||
          typeof params.method !== 'string' ||
          !Array.isArray(params.args)
        )
          throw new Error('Invalid browser command')
        break
    }
    return { frame: metadata(message, bytes, direction), message }
  }
  // Void extension responses legitimately contain only their request id.
  if (!Number.isSafeInteger(message.id) || (message.error !== undefined && typeof message.error !== 'string')) {
    throw new Error('Invalid extension response')
  }
  return { frame: metadata(message, bytes, direction), message }
}

export class FramedStream {
  private preface = 0
  private header = new Uint8Array(4)
  private headerUsed = 0
  private body: Uint8Array | undefined
  private received = 0
  private releaseBody?: () => void
  private readonly budget: PendingDataBudget
  private queued = new Set<() => void>()
  private writes: Promise<void> = Promise.resolve()
  private stopped = false
  private timer: ReturnType<typeof setTimeout> | undefined
  readonly ready: Promise<void>
  private resolveReady!: () => void
  private rejectReady!: (error: Error) => void

  constructor(
    private options: {
      write(bytes: Uint8Array): Promise<void>
      onMessage(bytes: Uint8Array, message: RecordEnvelope, takePayload: () => () => void): Promise<void>
      onError(error: Error): void
      handshakeMs?: number
      handshakeStartsOnRead?: boolean
      onFrame?(frame: FrameMetadata): void
      beforeWriteRecord?(frame: FrameMetadata): Promise<void>
      budget?: PendingDataBudget
    },
  ) {
    this.budget = options.budget ?? new PendingDataBudget()
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve
      this.rejectReady = reject
    })
    void this.ready.catch(() => {})
  }

  async start(): Promise<void> {
    if (!this.options.handshakeStartsOnRead && this.preface < PREFACE.length) this.startHandshakeTimer()
    try {
      await this.options.write(PREFACE)
    } catch {
      this.fail(new Error('Preface write failed'))
    }
  }

  async receive(chunk: Uint8Array): Promise<void> {
    if (this.stopped) throw new Error('Connection generation is closed')
    if (chunk.length > MAX_CHUNK) {
      this.fail(new Error('Raw chunk exceeds 64 KiB'))
      return
    }
    let releaseChunk: (() => void) | undefined
    try {
      releaseChunk = this.budget.reserve(chunk.length)
      if (this.options.handshakeStartsOnRead && !this.timer && this.preface === 0 && chunk.length)
        this.startHandshakeTimer()
      let offset = 0
      while (offset < chunk.length && !this.stopped) {
        if (this.preface < PREFACE.length) {
          if (chunk[offset++] !== PREFACE[this.preface++]) throw new Error('Protocol preface mismatch')
          if (this.preface === PREFACE.length) {
            clearTimeout(this.timer)
            this.resolveReady()
          }
          continue
        }
        if (!this.body) {
          this.header[this.headerUsed++] = chunk[offset++]
          if (this.headerUsed < 4) continue
          const length = new DataView(this.header.buffer).getUint32(0)
          if (length < 1 || length > MAX_RECORD) throw new Error('Record length outside 1..16777216')
          this.releaseBody = this.budget.reserve(length)
          this.body = new Uint8Array(length)
          this.received = 0
        }
        const take = Math.min(chunk.length - offset, this.body.length - this.received)
        this.body.set(chunk.subarray(offset, offset + take), this.received)
        this.received += take
        offset += take
        if (this.received === this.body.length) {
          const packet = this.body
          let release = this.releaseBody
          this.body = undefined
          this.releaseBody = undefined
          this.headerUsed = 0
          const takePayload = () => {
            if (!release) throw new Error('Record already transferred')
            const owned = release
            release = undefined
            return owned
          }
          try {
            const { frame, message } = this.readPacket(packet, 'read')
            this.options.onFrame?.(frame)
            await this.options.onMessage(packet, message, takePayload)
          } finally {
            release?.()
          }
        }
      }
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error('Invalid record'))
    } finally {
      releaseChunk?.()
    }
  }

  private readPacket(bytes: Uint8Array, direction: FrameMetadata['direction']) {
    // Reserve the number buffer and the largest decoded and quoted string fragment.
    // Materialized JS values are parser heap. An async application dispatch
    // takes the logical packet charge until the consumer has finished.
    const release = this.budget.reserve(4096 + 4 * (decodedStringChunk + 6) + 4)
    try {
      return validateFrame(parseWire(bytes), bytes.length, direction)
    } finally {
      release()
    }
  }

  send(json: string): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('Connection generation is closed'))
    let release: (() => void) | undefined
    try {
      const length = utf8Length(json)
      if (!length || length > MAX_RECORD) throw new Error('Record length outside 1..16777216')
      release = this.budget.reserve(length)
      // Caller-supplied text is borrowed synchronously. Only encoded bytes
      // survive this call, including when an earlier write is backpressured.
      const packet = encoder.encode(json)
      const { frame } = this.readPacket(packet, 'write')
      return this.queuePacket([packet], frame, release)
    } catch (error) {
      release?.()
      this.fail(error as Error)
      return Promise.reject(error)
    }
  }

  sendEnvelope(message: Record<string, unknown>): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('Connection generation is closed'))
    try {
      const { frame } = validateFrame(message, 0, 'write')
      const packet = encodeEnvelope(message, this.budget)
      return this.queuePacket(packet.parts, { ...frame, bytes: packet.length }, packet.release)
    } catch (error) {
      this.fail(error as Error)
      return Promise.reject(error)
    }
  }

  sendRecord(bytes: Uint8Array): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('Connection generation is closed'))
    let release: (() => void) | undefined
    try {
      if (!bytes.length || bytes.length > MAX_RECORD) throw new Error('Record length outside 1..16777216')
      release = this.budget.reserve(bytes.length)
      const { frame } = this.readPacket(bytes, 'write')
      // A Buffer slice can pin an arbitrarily larger backing store.
      const packet = bytes.byteLength === bytes.buffer.byteLength ? bytes : new Uint8Array(bytes)
      return this.queuePacket([packet], frame, release)
    } catch (error) {
      release?.()
      this.fail(error as Error)
      return Promise.reject(error)
    }
  }

  private queuePacket(parts: Uint8Array[], frame: FrameMetadata, releasePayload: () => void): Promise<void> {
    const release = () => {
      parts.length = 0
      releasePayload()
      this.queued.delete(release)
    }
    this.queued.add(release)
    const work = this.writes
      .then(async () => {
        await this.ready
        if (this.stopped) throw new Error('Connection generation is closed')
        await this.options.beforeWriteRecord?.(frame)
        if (this.stopped) throw new Error('Connection generation is closed')
        this.options.onFrame?.(frame)
        const header = new Uint8Array(4)
        new DataView(header.buffer).setUint32(0, frame.bytes)
        await this.options.write(header)
        for (const bytes of wireChunks(parts, frame.bytes, this.budget)) {
          if (this.stopped) throw new Error('Connection generation is closed')
          const releaseBridge = this.budget.reserve(bridgePayloadBytes(bytes.length))
          try {
            await this.options.write(bytes)
          } finally {
            releaseBridge()
          }
        }
        if (this.stopped) throw new Error('Connection generation is closed')
      })
      .finally(release)
    this.writes = work.catch(() => {})
    return work.catch((error) => {
      this.fail(error)
      throw error
    })
  }

  end(): void {
    this.fail(
      new Error(
        this.body || this.headerUsed || this.preface < 6
          ? 'Truncated protocol stream'
          : 'Application stream closed; outcome unknown',
      ),
    )
  }
  close(): void {
    this.stopped = true
    for (const release of this.queued) release()
    clearTimeout(this.timer)
    this.rejectReady(new Error('Connection generation is closed'))
    this.body = undefined
    this.releaseBody?.()
    this.releaseBody = undefined
  }
  private fail(error: Error): void {
    if (!this.stopped) {
      this.close()
      this.options.onError(error)
    }
  }
  private startHandshakeTimer(): void {
    this.timer = setTimeout(
      () => this.fail(new Error('Preface exchange timed out')),
      this.options.handshakeMs ?? 10_000,
    )
  }
}
