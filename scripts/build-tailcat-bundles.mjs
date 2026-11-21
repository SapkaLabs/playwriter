import { spawn, execFileSync } from 'node:child_process'
import { cp, mkdir, readFile, writeFile, readdir, rm, realpath, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path'
import { parseArgs } from 'node:util'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const suppliedAssets = process.env.PLAYWRITER_TAILCAT_ASSETS
const assets = suppliedAssets ? resolve(suppliedAssets) : join(root, 'dist/tailcat')
const { values } = parseArgs({
  options: { go: { type: 'string', default: 'go' }, testing: { type: 'boolean', default: false } },
})
const output = join(root, values.testing ? 'dist/public-derp-testing' : 'dist/public-derp')
const pnpmScript = process.env.npm_execpath
if (!pnpmScript) throw new Error('Run through pnpm tailcat:build')
async function run(args, env = process.env) {
  await new Promise((ok, fail) => {
    const child = spawn(process.execPath, args, { cwd: root, env, windowsHide: true, stdio: 'inherit' })
    child.on('error', fail)
    child.on('exit', (code) => (code === 0 ? ok() : fail(new Error(`Build stage failed (${code})`))))
  })
}
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim()
const sourceCommit = git('rev-parse', 'HEAD')
const sourceDirty = Boolean(git('status', '--porcelain', '--ignore-submodules=none'))
await run(['scripts/build-tailcat.mjs', '--out', assets, ...(suppliedAssets ? ['--verify'] : ['--go', values.go])])
await run([pnpmScript, '--filter', 'playwriter', 'build'], {
  ...process.env,
  PLAYWRITER_TAILCAT_ASSETS: '',
  TESTING: '',
})
const extensionOutput = join(root, 'extension/dist-derp-delivery')
if (relative(root, extensionOutput).replaceAll('\\', '/') !== 'extension/dist-derp-delivery')
  throw new Error('Unsafe extension output')
await rm(extensionOutput, { recursive: true, force: true })
await run([pnpmScript, '--filter', 'mcp-extension', 'build'], {
  ...process.env,
  PLAYWRITER_TAILCAT_ASSETS: assets,
  PLAYWRITER_EXTENSION_DIST: 'dist-derp-delivery',
  PLAYWRITER_PORT: '19987',
  PLAYWRITER_OPEN_WELCOME_PAGE: '0',
  TESTING: values.testing ? '1' : '',
  PRODUCTION: '',
})
await mkdir(output, { recursive: true })
const deliveredExtension = join(output, 'extension')
if (relative(output, deliveredExtension) !== 'extension') throw new Error('Unsafe delivered extension output')
await rm(deliveredExtension, { recursive: true, force: true })
await cp(extensionOutput, deliveredExtension, { recursive: true })
// Modern deploy derives a frozen lockfile. Hoisted output contains real package
// directories, so Windows junctions cannot bind the bundle to its build path.
const controller = join(output, 'controller')
if (relative(output, controller) !== 'controller') throw new Error('Unsafe controller output')
await rm(controller, { recursive: true, force: true })
await run(
  [
    pnpmScript,
    '--config.inject-workspace-packages=true',
    '--config.node-linker=hoisted',
    '--filter',
    'playwriter',
    'deploy',
    '--prod',
    controller,
  ],
  { ...process.env, npm_config_ignore_scripts: 'true' },
)
// Deploy's explicit `src` include also picks up ignored screenshots produced by
// local tests. Ship only repository source files from that tree.
const sourceFiles = new Set(
  execFileSync('git', ['ls-files', '-z', '--', 'playwriter/src'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  })
    .split('\0')
    .filter(Boolean)
    .map((path) => path.slice('playwriter/'.length)),
)
async function pruneUntrackedSource(directory, prefix = 'src/') {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    const key = prefix + entry.name
    if (entry.isSymbolicLink()) throw new Error('Unexpected link in deployed source')
    if (entry.isDirectory()) await pruneUntrackedSource(path, key + '/')
    else if (!sourceFiles.has(key) || (!values.testing && isTestFile(key))) await rm(path)
  }
}
function isTestFile(path) {
  return (
    path.endsWith('_test.go') ||
    /(?:^|\/)(?:[^/]+\.test|test-utils|test-declarations|fixture|mcp-client)\.(?:ts|m?js|d\.ts)(?:\.map)?$/.test(path)
  )
}
async function pruneTests(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) await pruneTests(path)
    else if (isTestFile(entry.name)) await rm(path)
  }
}
// pnpm deploy can install optional peer tools (such as Vitest) even with
// --prod. Keep packages reachable from the CLI's required dependency graph.
async function pruneDevelopmentPackages(root) {
  const packages = new Set()
  async function visit(directory) {
    if (packages.has(directory)) return
    packages.add(directory)
    const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
    const names = new Set(Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies }))
    for (const name of Object.keys(pkg.peerDependencies ?? {})) {
      if (!pkg.peerDependenciesMeta?.[name]?.optional) names.add(name)
    }
    for (const name of names) {
      let parent = directory
      while (parent === root || parent.startsWith(root + sep)) {
        const dependency = join(parent, 'node_modules', name)
        if (await stat(join(dependency, 'package.json')).catch(() => false)) {
          await visit(dependency)
          break
        }
        parent = dirname(parent)
      }
    }
  }
  await visit(root)
  async function prune(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch((e) => {
      if (e.code === 'ENOENT') return []
      throw e
    })) {
      const path = join(directory, entry.name)
      if (entry.name.startsWith('@')) await prune(path)
      else if (packages.has(path)) await prune(join(path, 'node_modules'))
      else await rm(path, { recursive: true, force: true })
    }
  }
  await prune(join(root, 'node_modules'))
}

await pruneUntrackedSource(join(controller, 'src'))
if (!values.testing) {
  await pruneTests(join(controller, 'dist'))
  await pruneDevelopmentPackages(controller)
  // Keep the two supervisor entry points executable without packaging fault
  // controls or their development source. Bun is already the bundle compiler.
  const compile = `
    const path = process.argv[1]
    const compiler = new Bun.Transpiler({
      loader: 'js', target: 'node', minifySyntax: true, deadCodeElimination: true,
      define: { 'process.env.PLAYWRITER_TAILCAT_TESTS': 'undefined' }
    })
    await Bun.write(path, compiler.transformSync(await Bun.file(path).text()))
  `
  for (const name of ['native', 'controller']) {
    const path = join(controller, 'dist/tailcat-tunnel', name + '.js')
    execFileSync(process.env.BUN_EXECUTABLE || 'bun', ['-e', compile, path], { windowsHide: true })
    await rm(join(controller, 'src/tailcat-tunnel', name + '.ts'))
    await rm(path + '.map', { force: true })
  }
}
await cp(assets, join(controller, 'tailcat'), { recursive: true })
await writeFile(join(controller, 'playwriter.cmd'), '@echo off\r\nnode "%~dp0bin.js" %*\r\n')
await writeFile(join(controller, 'playwriter-tailcat.cmd'), '@echo off\r\nnode "%~dp0tailcat-bin.js" %*\r\n')
await cp(join(root, 'LICENSE'), join(output, 'LICENSE'))
const files = []
async function inventory(path, prefix = '') {
  for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isSymbolicLink()) {
      // POSIX pnpm creates executable shims as internal relative symlinks.
      const shim = join(path, entry.name)
      const target = await realpath(shim)
      const dest = relative(dirname(shim), target).split(sep).join('/')
      if (
        !path.endsWith(sep + '.bin') ||
        !target.startsWith(controller + sep) ||
        isAbsolute(dest) ||
        !/^[\w.@+/-]+$/.test(dest) ||
        !(await stat(target)).isFile()
      )
        throw new Error('Unexpected delivery link')
      await rm(shim)
      await writeFile(shim, '#!/bin/sh\nexec "$(dirname "$0")/' + dest + '" "$@"\n', { mode: 0o755 })
      const bytes = await readFile(shim)
      files.push({
        path: prefix + entry.name,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      })
      continue
    }
    if (entry.isDirectory()) await inventory(join(path, entry.name), prefix + entry.name + '/')
    else if (entry.isFile()) {
      const bytes = await readFile(join(path, entry.name))
      files.push({
        path: prefix + entry.name,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      })
    }
  }
}
const license = await readFile(join(output, 'LICENSE'))
files.push({ path: 'LICENSE', bytes: license.length, sha256: createHash('sha256').update(license).digest('hex') })
await inventory(join(output, 'extension'), 'extension/')
await inventory(controller, 'controller/')
await writeFile(
  join(output, 'delivery.json'),
  JSON.stringify(
    {
      sourceCommit,
      sourceDirty,
      controller: controller.slice(output.length + 1).replaceAll('\\', '/'),
      node: process.version,
      requiredNode: JSON.parse(
        await readFile(join(controller, 'node_modules/@xmorse/playwright-core/package.json'), 'utf8'),
      ).engines.node,
      testing: values.testing,
      files,
    },
    null,
    2,
  ) + '\n',
)
const digest = createHash('sha256')
  .update(await readFile(join(output, 'delivery.json')))
  .digest('hex')
console.log(`Tailcat bundle: ${output}\nTrusted delivery manifest SHA-256: ${digest}`)
