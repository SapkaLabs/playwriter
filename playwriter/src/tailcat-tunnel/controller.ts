import { createHash, randomBytes } from 'node:crypto'
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { PUBLIC_DERP_MAP, FramedStream, PendingDataBudget, MAX_CHUNK, type FrameMetadata } from './protocol.js'
import { descriptorConfiguration, validateSessionHello, type Descriptor } from './descriptor.js'
import { fetchDERPMap } from './map.js'
import { ConfigurationError, isRecord } from './config.js'

function launcherFor(nativePath: string): string {
  return join(dirname(nativePath), process.platform === 'win32' ? 'tailcat-launcher.exe' : 'tailcat-launcher')
}
export type { Descriptor } from './descriptor.js'

async function validateDescriptor(
  value: unknown,
  nativePath: string,
  assertedURL?: string,
): Promise<{ descriptor: Descriptor; regionId: number }> {
  const descriptor = descriptorConfiguration(value, assertedURL)
  if (descriptor.derpMapURL !== PUBLIC_DERP_MAP && assertedURL === undefined)
    throw new ConfigurationError(
      'SERVER_APPROVAL_REQUIRED',
      'Approve the custom map operator with --derp-map-url or --profile before connecting',
    )
  let regionId: number
  try {
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(
        launcherFor(nativePath),
        ['--address-region'],
        {
          windowsHide: true,
          timeout: 5000,
          maxBuffer: 256,
        },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      )
      child.stdin?.on('error', reject)
      child.stdin?.end(descriptor.addr)
    })
    regionId = Number(output.trim())
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new ConfigurationError(
        'TRANSPORT_UNAVAILABLE',
        'Tailcat native runtime is missing. Use the Tailcat developer bundle.',
      )
    }
    throw new ConfigurationError('DESCRIPTOR_INVALID', 'Address requires a nonzero PSK and a valid server key')
  }
  // Short addresses select a region from the validated map, never embedded destinations.
  if (
    !Number.isSafeInteger(regionId) ||
    !(descriptor.v === 1 ? [301, 302, 303, 304].includes(regionId) : descriptor.regionId === regionId)
  ) {
    throw new ConfigurationError(
      'DESCRIPTOR_INVALID',
      'Address requires a nonzero PSK, server key and matching configured region',
    )
  }
  return { descriptor, regionId }
}

function ownedChild(module: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  const extension = import.meta.url.endsWith('.ts') ? '.ts' : '.js'
  return spawn(
    process.execPath,
    [
      ...(extension === '.ts' ? ['--import', 'tsx'] : []),
      fileURLToPath(new URL(module + extension, import.meta.url)),
      ...args,
    ],
    {
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
    },
  )
}

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((ok, fail) => {
    probe.once('error', fail)
    probe.listen(0, '127.0.0.1', ok)
  })
  const address = probe.address()
  const port = typeof address === 'object' && address ? address.port : 0
  await new Promise<void>((ok) => probe.close(() => ok()))
  return port
}

export async function connectTailcat(options: {
  descriptor: unknown
  nativePath: string
  stateDirectory: string
  listen?: string
  assertedMapURL?: string
  onFailure?(message: string): void
  signal?: AbortSignal
  testBeforeWrite?(frame: FrameMetadata): Promise<void>
}) {
  const startedAt = Date.now()
  const { descriptor, regionId } = await validateDescriptor(
    options.descriptor,
    options.nativePath,
    options.assertedMapURL,
  )
  const configuration = await fetchDERPMap(descriptor.derpMapURL, {
    signal: options.signal,
    regionId,
    expectedHash: descriptor.v === 2 ? descriptor.derpMapSha256 : undefined,
  })
  options.signal?.throwIfAborted()
  if (!/^127\.0\.0\.1:(0|[1-9]\d{0,4})$/.test(options.listen ?? '127.0.0.1:0'))
    throw new Error('Listen must be 127.0.0.1:<port>')
  await mkdir(options.stateDirectory, { recursive: true, mode: 0o700 })
  const env = {
    ...process.env,
    PLAYWRITER_TELEMETRY: '0',
    PLAYWRITER_EXEC_TIMEOUT: '30000',
    LOCALAPPDATA: join(options.stateDirectory, 'cache'),
    APPDATA: join(options.stateDirectory, 'config'),
    XDG_CACHE_HOME: join(options.stateDirectory, 'cache'),
    XDG_CONFIG_HOME: join(options.stateDirectory, 'config'),
    PLAYWRITER_LOG_FILE_PATH: join(options.stateDirectory, 'relay.log'),
    PLAYWRITER_CDP_LOG_FILE_PATH: join(options.stateDirectory, 'cdp.jsonl'),
  }
  for (const key of [
    'PLAYWRITER_TOKEN',
    'PLAYWRITER_HOST',
    'PLAYWRITER_SESSION',
    'PLAYWRITER_REMOTE',
    'TAILCAT_DERPMAP_URL',
  ])
    delete env[key as keyof typeof env]
  const relayToken = randomBytes(32).toString('hex')
  const localId = randomBytes(16).toString('hex')
  const connectionId = randomBytes(16).toString('hex')
  const path = `/tunnel/${localId}/extension`
  let terminal = false
  let disposal: Promise<void> = Promise.resolve()
  let sessionId = ''
  let host = ''
  let relay: ChildProcess | undefined
  let socket: WebSocket | null = null
  let nativePid = 0
  const requests = new Map<number, ReturnType<typeof setTimeout>>()
  const trace: Array<Record<string, unknown>> = []
  const budget = new PendingDataBudget()
  let attach: () => void = () => {}
  let cancelAttach: (error: Error) => void = () => {}
  const attached = new Promise<void>((ok, reject) => {
    attach = ok
    cancelAttach = reject
  })
  void attached.catch(() => {})
  const server = createServer((_request, response) => {
    response.writeHead(404).end()
  })
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024, perMessageDeflate: false })
  let established!: () => void
  let rejectEstablished!: (error: Error) => void
  const establishment = new Promise<void>((ok, reject) => {
    established = ok
    rejectEstablished = reject
  })
  void establishment.catch(() => {})
  // A length-prefixed configuration shares the private stdin pipe with subsequent
  // records. ReadFull in the launcher consumes exactly the configuration bytes.
  const config = Buffer.from(JSON.stringify({ ...configuration, map: undefined, addr: descriptor.addr }))
  const length = Buffer.alloc(4)
  length.writeUInt32BE(config.length)
  const native = ownedChild('./native', [launcherFor(options.nativePath)], env)
  native.stdin!.on('error', () => fail('Native configuration pipe closed'))
  native.stdin!.write(length)
  native.stdin!.write(config)
  let remoteGeneration: number | null = descriptor.v === 1 ? 0 : null
  native.on('message', (message: unknown) => {
    if (terminal) return
    if (isRecord(message) && Object.keys(message).length === 1) {
      if (typeof message.nativePid === 'number' && Number.isSafeInteger(message.nativePid) && message.nativePid > 0) {
        nativePid = message.nativePid
        return
      }
      if (message.stage === 'stream-established') {
        clearTimeout(startup)
        established()
        return
      }
      if (
        process.env.PLAYWRITER_TAILCAT_TESTS === '1' &&
        typeof message.pipeReadBytes === 'number' &&
        Number.isSafeInteger(message.pipeReadBytes)
      ) {
        trace.push({ stage: 'native-child-read', at: Date.now(), bytes: message.pipeReadBytes })
        if (trace.length > 512) trace.shift()
        return
      }
      if (message.exited === true || message.error === 'Native process failed to start')
        return fail('Native transport stopped')
    }
    fail('Invalid native supervisor message')
  })
  const startup = setTimeout(
    () => fail('Native startup timed out (60 s)'),
    Math.max(1, 60_000 - (Date.now() - startedAt)),
  )
  const stream = new FramedStream({
    budget,
    beforeWriteRecord: process.env.PLAYWRITER_TAILCAT_TESTS === '1' ? options.testBeforeWrite : undefined,
    onFrame: (frame) => {
      trace.push({ stage: 'controller-frame', at: Date.now(), ...frame })
      if (trace.length > 512) trace.shift()
      if (frame.direction === 'write' && frame.id !== undefined && frame.method) {
        if (requests.has(frame.id)) throw new Error('Duplicate outstanding extension request')
        requests.set(
          frame.id,
          setTimeout(() => fail('Tailcat command timed out (30 s); outcome unknown'), 30_000),
        )
      }
    },
    write: (bytes) =>
      new Promise((ok, reject) => {
        if (terminal || !native.stdin) {
          reject(new Error('Terminal connection generation'))
          return
        }
        native.stdin.write(bytes, (error) => (error ? reject(error) : ok()))
      }),
    onMessage: async (bytes, message) => {
      if (terminal) return
      if (descriptor.v === 2 && message.method === 'hello') {
        if (remoteGeneration !== null) throw new ConfigurationError('SESSION_MISMATCH', 'Repeated session hello')
        remoteGeneration = validateSessionHello(
          descriptor,
          isRecord(message.params) ? message.params.tailcatSession : undefined,
        )
      }
      if (remoteGeneration === null)
        throw new ConfigurationError('SESSION_MISMATCH', 'Missing authenticated session hello')
      if (typeof message.id === 'number' && !message.method) {
        clearTimeout(requests.get(message.id))
        requests.delete(message.id)
      }
      // Retain only this decoded record until the real relay attaches. Pull-based
      // native reads backpressure subsequent events rather than duplicating queues.
      await attached
      if (!terminal) await sendWS(bytes)
    },
    onError: (error) => fail(error.message),
  })
  const failures: string[] = []
  let reportedFailure = false
  function fail(message: string) {
    if (terminal) return
    failures.push(message)
    reportedFailure = true
    options.onFailure?.(message + '; outcome unknown for dispatched actions; reconnect manually, do not retry blindly')
    void close().catch(() => options.onFailure?.('An owned process did not exit'))
  }
  async function close() {
    if (terminal) return disposal
    terminal = true
    const children = relay ? [native, relay] : [native]
    disposal = Promise.all(
      children.map(
        (child) =>
          new Promise<void>((resolve, reject) => {
            if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return resolve()
            const timer = setTimeout(
              () => reject(new ConfigurationError('CLEANUP_FAILED', 'An owned process did not exit')),
              4000,
            )
            child.once('exit', () => {
              clearTimeout(timer)
              resolve()
            })
          }),
      ),
    ).then(() => {})
    if (requests.size && !reportedFailure) {
      const message = 'Controller disconnected with dispatched commands; outcome unknown. Re-observe before retrying.'
      failures.push(message)
      options.onFailure?.(message)
    }
    clearTimeout(startup)
    rejectEstablished(new Error('Native stream establishment cancelled'))
    for (const timer of requests.values()) clearTimeout(timer)
    requests.clear()
    // Terminate the dedicated relay before releasing its browser socket. Otherwise
    // a pending Playwright call may settle during detach and look like a completed
    // script. Closing the HTTP connection reports the dispatched outcome as unknown.
    relay?.kill()
    stream.close()
    socket?.terminate()
    cancelAttach(new Error('Connection generation is closed'))
    // The relay owns only this connection's in-memory session; process disposal
    // removes it and prevents stock remote redials from reviving the generation.
    // IPC disconnect triggers each child's owned-resource cleanup, including native on Windows.
    if (native.connected) native.disconnect()
    if (relay?.connected) relay.disconnect()
    wss.close()
    server.close()
    await disposal
  }
  options.signal?.addEventListener(
    'abort',
    () => {
      void close().catch(() => options.onFailure?.('An owned process did not exit'))
    },
    { once: true },
  )
  if (options.signal?.aborted) {
    await close()
    throw new Error('Controller startup cancelled')
  }
  async function sendWS(bytes: Uint8Array) {
    const peer = socket
    if (!peer || peer.readyState !== WebSocket.OPEN) throw new Error('Adapter WS queue exceeded or closed')
    // This side is the unmasked WS server. ws sends the original byte view as
    // a text frame. The stream owns it until the send callback acknowledges it.
    await new Promise<void>((ok, reject) =>
      peer.send(bytes, { binary: false, compress: false }, (error) => (error ? reject(error) : ok())),
    )
  }
  native.once('error', () => fail('Native pipe supervisor failed'))
  native.once('exit', () => fail('Native pipe supervisor exited'))
  native.stdout!.on('end', () => stream.end())
  native.stdout!.on('data', (bytes: Buffer) => {
    native.stdout!.pause()
    if (process.env.PLAYWRITER_TAILCAT_TESTS === '1') {
      trace.push({ stage: 'native-pipe-read', at: Date.now(), bytes: bytes.length })
      if (trace.length > 512) trace.shift()
    }
    void (async () => {
      for (let offset = 0; offset < bytes.length; offset += MAX_CHUNK)
        await stream.receive(bytes.subarray(offset, offset + MAX_CHUNK))
    })()
      .then(() => {
        if (process.env.PLAYWRITER_TAILCAT_TESTS === '1') {
          trace.push({ stage: 'native-pipe-resume', at: Date.now() })
          if (trace.length > 512) trace.shift()
        }
        native.stdout!.resume()
      })
      .catch(() => fail('Native frame ingress failed'))
  })
  // IPC and stdout are independent pipes. Hold binary ingress until the local
  // launcher notification arrives; neither a peer byte nor buffering proves Dial.
  native.stdout!.pause()
  try {
    await establishment
    await stream.start()
    native.stdout!.resume()
    await stream.ready
    if (terminal) throw new Error('Controller startup cancelled')
    clearTimeout(startup)
    let claimed = false
    server.on('upgrade', (request, peer, head) => {
      if (
        terminal ||
        claimed ||
        request.url !== path ||
        request.headers.origin ||
        request.headers.host !== `127.0.0.1:${adapterPort}`
      ) {
        peer.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        return
      }
      claimed = true
      wss.handleUpgrade(request, peer, head, (ws) => {
        socket = ws
        attach()
        ws.on('close', () => fail('Relay adapter connection closed'))
        ws.on('error', () => fail('Relay adapter socket failed'))
        ws.on('message', (data, binary) => {
          if (terminal) return
          if (remoteGeneration === null) {
            fail('SESSION_MISMATCH: session not verified')
            return
          }
          if (binary || !Buffer.isBuffer(data)) {
            fail('Invalid or overflowing relay frame')
            return
          }
          // Framing owns this raw record and its shared quota; do not retain an
          // additional JSON/encoded copy in a second adapter queue.
          void stream.sendRecord(data).catch(() => fail('Native frame write failed; outcome unknown'))
        })
      })
    })
    await new Promise<void>((ok, reject) => {
      server.once('error', reject)
      server.listen(Number((options.listen ?? '127.0.0.1:0').split(':')[1]), '127.0.0.1', ok)
    })
    const address = server.address()
    const adapterPort = typeof address === 'object' && address ? address.port : 0
    const wsURL = `ws://127.0.0.1:${adapterPort}${path}`
    const relayPort = await freePort()
    if (terminal) throw new Error('Controller startup cancelled')
    host = `http://127.0.0.1:${relayPort}`
    relay = ownedChild('./relay', [String(relayPort), options.stateDirectory], { ...env, PLAYWRITER_TOKEN: relayToken })
    relay.on('message', (message: unknown) => {
      if (isRecord(message) && message.executeFailed === true) fail('Tailcat operation failed; outcome unknown')
    })
    relay.once('exit', () => fail('Owned relay exited'))
    await new Promise<void>((ok, reject) => {
      const timer = setTimeout(() => reject(new Error('Owned relay startup timed out')), 15_000)
      relay!.once('message', (message: unknown) => {
        clearTimeout(timer)
        isRecord(message) && message.ready === true ? ok() : reject(new Error('Relay failed'))
      })
      relay!.once('exit', () => {
        clearTimeout(timer)
        reject(new Error('Owned relay exited during startup'))
      })
    })
    if (terminal) throw new Error('Controller startup cancelled')
    const response = await fetch(host + '/cli/session/new', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + relayToken },
      body: JSON.stringify({ remoteControlUrl: wsURL, tabGroup: 'derp', cwd: options.stateDirectory }),
      signal: AbortSignal.timeout(15_000),
    })
    const session = (await response.json()) as { id: string; mode: string; extensionId: string }
    const expected = 'remote:' + createHash('sha256').update(wsURL).digest('hex')
    if (!response.ok || session.mode !== 'remote' || session.extensionId !== expected || terminal)
      throw new Error('Real remote hello/targets or explicit session binding failed')
    sessionId = session.id
    return {
      connectionId,
      relayToken,
      host,
      sessionId,
      extensionId: expected,
      adapterPort,
      relayPort,
      nativePid,
      relayPid: relay.pid,
      adapterPid: process.pid,
      failures,
      trace,
      close,
      isTerminal: () => terminal,
    }
  } catch (error) {
    await close()
    if (error instanceof ConfigurationError) throw error
    // Export only known local diagnostics, never native library error text.
    const failure = failures[0] ?? ''
    if (failure.startsWith('SESSION_MISMATCH:'))
      throw new ConfigurationError('SESSION_MISMATCH', 'Authenticated session does not match connection information')
    if (failure.includes('Preface exchange timed out'))
      throw new ConfigurationError('HANDSHAKE_TIMEOUT', 'Preface exchange timed out; reconnect manually')
    if (failure.includes('startup timed out'))
      throw new ConfigurationError('STARTUP_TIMEOUT', 'Selected server startup timed out; retry explicitly')
    throw new ConfigurationError(
      'CONTROLLER_UNAVAILABLE',
      'Selected peer is unreachable or busy; do not replace an active controller. Retry manually or Stop and Start sharing',
    )
  }
}
