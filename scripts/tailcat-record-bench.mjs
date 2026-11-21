// Measure a benign maximum record with the shipped framer and Chrome's actual
// JSON port. A fixture receiver acknowledges each chunk in a disposable profile.
import { createRequire } from 'node:module'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
const { chromium } = createRequire(new URL('../playwriter/package.json', import.meta.url))('@xmorse/playwright-core')
async function installReceiver({ codec, protocol, shape }) {
  const decode = codec
    ? (await import(chrome.runtime.getURL('assets/' + codec))).d
    : (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
  const { F: Framer, P: Budget } = await import(chrome.runtime.getURL('assets/' + protocol))
  const budget = new Budget()
  const stats = (globalThis.fixtureStats = {})
  let failed = false
  const stream = new Framer({
    budget,
    onError: () => {
      failed = true
    },
    write: async () => {},
    onMessage: async (packet, parsed) => {
      const envelope = typeof packet === 'string' ? JSON.parse(packet) : parsed
      stats.heapAtParsedDispatch = performance.memory.usedJSHeapSize
      stats.parsed =
        envelope.id === 1 &&
        (shape === 'objects'
          ? envelope.result.items.length === 1048576 && Array.isArray(envelope.result.items.at(-1))
          : envelope.result.length === 16777196)
    },
  })
  stats.receiverHeapStart = performance.memory.usedJSHeapSize
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'pw-record-fixture') return
    port.onMessage.addListener(async ({ base64 }) => {
      try {
        const bytes = decode(base64)
        stats.heapBeforeLastReceive = performance.memory.usedJSHeapSize
        await stream.receive(bytes)
        stats.receiverFramerHighWater = budget.highWaterBytes
        port.postMessage(failed ? -1 : bytes.length)
      } catch {
        port.postMessage(-1)
      }
    })
  })
}

async function sendFixture({ protocol, codec, shape }) {
  const { F: Framer, P: Budget } = await import(chrome.runtime.getURL('assets/' + protocol))
  const encode = codec
    ? (await import(chrome.runtime.getURL('assets/' + codec))).e
    : (bytes) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''))
  const port = chrome.runtime.connect({ name: 'pw-record-fixture' })
  let ack
  port.onMessage.addListener((n) => ack(n))
  const budget = new Budget()
  let charged = 0,
    peak = 0,
    messages = 0,
    raw = 0
  const reserve = budget.reserve.bind(budget)
  budget.reserve = (bytes) => {
    const release = reserve(bytes)
    charged += bytes
    peak = Math.max(charged, peak)
    return () => {
      charged -= bytes
      release()
    }
  }
  const pageHeapStart = performance.memory.usedJSHeapSize
  let pageHeapSampledHighWater = pageHeapStart
  const stream = new Framer({
    budget,
    onError: () => {},
    onMessage: async () => {},
    write: async (bytes) => {
      const confirmation = new Promise((resolve) => {
        ack = resolve
      })
      port.postMessage({ base64: encode(bytes) })
      pageHeapSampledHighWater = Math.max(pageHeapSampledHighWater, performance.memory.usedJSHeapSize)
      if ((await confirmation) !== bytes.length) throw Error('Fixture receiver rejected the chunk')
      messages++
      raw += bytes.length
    },
  })
  await stream.start()
  await stream.receive(new Uint8Array([80, 87, 84, 67, 49, 10]))
  const limit = 16 * 1024 * 1024,
    count = 1048576
  const value =
    shape === 'text'
      ? { id: 1, result: 'x'.repeat(limit - JSON.stringify({ id: 1, result: '' }).length) }
      : {
          id: 1,
          result: {
            items: Array(count).fill([]),
            padding: 'x'.repeat(
              limit - JSON.stringify({ id: 1, result: { items: [], padding: '' } }).length - (3 * count - 1),
            ),
          },
        }
  const start = performance.now()
  if (stream.sendEnvelope) await stream.sendEnvelope(value)
  else await stream.send(JSON.stringify(value))
  const elapsedMs = Math.round(performance.now() - start)
  const over = await stream.send(' '.repeat(limit + 1)).then(
    () => false,
    (e) => e.message.includes('Record length'),
  )
  stream.close()
  port.disconnect()
  if (!over || raw !== 16777226 || messages !== 258) throw Error('Maximum-record fixture failed')
  return {
    extension: chrome.runtime.getManifest().version,
    elapsedMs,
    raw,
    messages,
    acknowledgements: messages,
    queueHighWater: budget.highWaterBytes ?? peak,
    pageHeapStart,
    pageHeapSampledHighWater,
  }
}

for (const directory of process.argv.slice(2)) {
  const extension = resolve(directory),
    assets = await readdir(join(extension, 'assets'))
  const protocol = assets.find((path) => /^protocol-.*\.js$/.test(path))
  const codec = assets.find((path) => /^base64-.*\.js$/.test(path))
  if (!protocol) throw Error('Missing packaged protocol')
  if (
    !codec &&
    !(await readFile(join(extension, 'offscreen.js'), 'utf8')).includes(
      'btoa(Array.from(data.result, (b) => String.fromCharCode(b)).join(""))',
    )
  )
    throw Error('Unrecognized baseline codec')
  for (const shape of ['text', 'objects']) {
    const profile = await mkdtemp(join(tmpdir(), 'pw-record-bench-'))
    let context
    try {
      context = await chromium.launchPersistentContext(profile, {
        executablePath: process.env.PLAYWRITER_TEST_BROWSER,
        headless: true,
        ignoreDefaultArgs: ['--disable-extensions'],
        args: [
          '--enable-precise-memory-info',
          '--disable-extensions-except=' + extension,
          '--load-extension=' + extension,
        ],
      })
      const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'))
      const url = new URL('src/tailcat-share.html', worker.url()).href
      const params = { protocol, codec, shape }
      const receiver = await context.newPage()
      await receiver.goto(url)
      await receiver.evaluate(installReceiver, params)
      const sender = await context.newPage()
      await sender.goto(url)
      const sample = await sender.evaluate(sendFixture, params)
      const received = await receiver.evaluate(() => globalThis.fixtureStats)
      if (!received.parsed) throw Error('Maximum record did not reach parsed dispatch')
      console.log(
        JSON.stringify({
          browser: context.browser().version(),
          platform: process.platform,
          shape,
          ...sample,
          ...received,
        }),
      )
    } finally {
      await context?.close()
      await rm(profile, { recursive: true, force: true })
    }
  }
}
