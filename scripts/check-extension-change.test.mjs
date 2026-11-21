import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

test('extension changes require both a higher version and a new Playwriter changeset', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pw-extension-release-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const archive = join(root, 'inputs.tar')
  const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim()
  execFileSync('git', ['archive', '-o', archive, 'HEAD', 'extension', '.changeset'])
  execFileSync('tar', ['xf', archive, '-C', root])
  const options = {
    cwd: root,
    windowsHide: true,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_DIR: gitDir,
      GIT_INDEX_FILE: join(root, 'index'),
      GIT_WORK_TREE: root,
    },
  }
  execFileSync('git', ['read-tree', 'HEAD'], options)
  const check = () => spawnSync(process.execPath, [resolve('scripts/check-extension-change.mjs'), 'HEAD'], options)
  const path = join(root, 'extension/manifest.json')
  const manifest = JSON.parse(await readFile(path, 'utf8'))
  manifest.name = 'Fixture extension'
  await writeFile(path, JSON.stringify(manifest))
  assert.match(check().stderr, /Increase the extension manifest version/)
  const parts = manifest.version.split('.').map(Number)
  parts[parts.length - 1]++
  manifest.version = parts.join('.')
  await writeFile(path, JSON.stringify(manifest))
  assert.match(check().stderr, /Add a playwriter changeset/)
  await writeFile(join(root, '.changeset', 'release-fixture.md'), '---\n"playwriter": patch\n---\n\nFixture.\n')
  assert.equal(check().status, 0)
})
