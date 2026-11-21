import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'

// Approved seam 6: exercise the actual provisioning entry point and emitted assets.
test('pinned dependency provisioning emits matching native, WASM and Go runtime with verifiable hashes', (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'pw-tailcat-build-'))
  t.after(() => {
    // Go makes module-cache directories read-only on POSIX.
    spawnSync(go, ['clean', '-modcache'], { env: { ...process.env, GOMODCACHE: join(cache, 'modcache') } })
    rmSync(workspace, { recursive: true, force: true })
  })
  const cache = join(workspace, 'cache')
  const out = join(workspace, 'assets')
  const go =
    process.env.TAILCAT_GO || resolve('tmp/tailcat-build/go/bin', process.platform === 'win32' ? 'go.exe' : 'go')
  const goRoot = spawnSync(go, ['env', 'GOROOT'], { encoding: 'utf8' })
  assert.equal(goRoot.status, 0, goRoot.stderr)
  const result = spawnSync(
    process.execPath,
    ['scripts/build-tailcat.mjs', '--go', go, '--cache', cache, '--out', out],
    { encoding: 'utf8', timeout: 300_000 },
  )
  assert.equal(result.status, 0, result.stderr)
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))
  assert.equal(manifest.source.commit, 'e00cdde6ff787f801361ff85ed085775c775d4c5')
  assert.match(manifest.toolchain, /^go version go1\.27\.2 /)
  assert.deepEqual([...readFileSync(join(out, 'main.wasm')).subarray(0, 4)], [0, 97, 115, 109])
  assert.deepEqual(
    readFileSync(join(out, 'wasm_exec.js')),
    readFileSync(join(goRoot.stdout.trim(), 'lib/wasm/wasm_exec.js')),
  )
  const verification = spawnSync(process.execPath, ['scripts/build-tailcat.mjs', '--verify', '--out', out], {
    encoding: 'utf8',
  })
  assert.equal(verification.status, 0, verification.stderr)
  assert.ok(manifest.files.some((f) => f.path === (process.platform === 'win32' ? 'tailcat.exe' : 'tailcat')))
  const launcherName = process.platform === 'win32' ? 'tailcat-launcher.exe' : 'tailcat-launcher'
  assert.ok(manifest.files.some((f) => f.path === launcherName))
  const launcher = spawnSync(join(out, launcherName), ['--help'], { encoding: 'utf8' })
  assert.equal(launcher.status, 0, launcher.stderr)
  assert.match(launcher.stdout, /Playwriter Tailcat launcher/)
  assert.ok(manifest.files.some((f) => f.path === 'notices/tailcat-LICENSE'))
  const stale = { ...manifest, launcher: { ...manifest.launcher, sha256: '0'.repeat(64) } }
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(stale))
  const staleCheck = spawnSync(process.execPath, ['scripts/build-tailcat.mjs', '--verify', '--out', out], {
    encoding: 'utf8',
  })
  assert.equal(staleCheck.status, 1)
  assert.match(staleCheck.stderr, /Cached assets do not match/)
  const userFile = join(cache, 'source', 'user-notes')
  writeFileSync(userFile, 'keep')
  const dirty = spawnSync(process.execPath, ['scripts/build-tailcat.mjs', '--go', go, '--cache', cache, '--out', out], {
    encoding: 'utf8',
  })
  assert.equal(dirty.status, 1)
  assert.match(dirty.stderr, /source has changes/)
  assert.equal(readFileSync(userFile, 'utf8'), 'keep')
})
