import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'

test('rejects changed contents and replacement inventories before smoke tests', async (t) => {
  const bundle = await mkdtemp(join(tmpdir(), 'pw-delivery-verification-'))
  t.after(() => rm(bundle, { recursive: true, force: true }))
  for (const area of ['controller', 'extension']) {
    const notices = join(bundle, area, 'tailcat/notices')
    await mkdir(notices, { recursive: true })
    for (const name of ['tailcat-LICENSE', 'go-LICENSE']) await writeFile(join(notices, name), 'fixture')
  }
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
  const harmless = Buffer.from('console.log("fixture")')
  const manifest = JSON.stringify({
    files: [{ path: 'controller/bin.js', bytes: harmless.length, sha256: digest(harmless) }],
  })
  const trusted = digest(manifest)
  await writeFile(join(bundle, 'delivery.json'), manifest)
  await writeFile(join(bundle, 'controller/bin.js'), 'changed')
  const verify = () =>
    spawnSync(process.execPath, ['scripts/verify-tailcat-bundle.mjs', '--bundle', bundle, '--sha256', trusted], {
      encoding: 'utf8',
    })
  const changed = verify()
  assert.equal(changed.status, 1)
  assert.match(changed.stderr, /Bundle hash mismatch/)
  await writeFile(join(bundle, 'delivery.json'), manifest + ' ')
  const replacement = verify()
  assert.equal(replacement.status, 1)
  assert.match(replacement.stderr, /differs from the trusted digest/)
})
