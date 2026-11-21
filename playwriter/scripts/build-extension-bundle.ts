import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const playwriterDir = path.join(__dirname, '..')
const repoRoot = path.join(playwriterDir, '..')
const extensionDir = path.join(repoRoot, 'extension')
const extensionOutDirName = 'dist-packaged'
const extensionOutDir = path.join(extensionDir, extensionOutDirName)
const bundledExtensionDir = path.join(playwriterDir, 'dist', 'extension')

function runCommand({
  command,
  args,
  cwd,
  env,
}: {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: 'inherit',
    })

    child.on('error', (error) => {
      reject(error)
    })

    child.on('exit', (code) => {
      if (code === 0) {
        resolve()
        return
      }
      reject(new Error(`Command failed with exit code ${code}: ${command} ${args.join(' ')}`))
    })
  })
}

async function main(): Promise<void> {
  const pnpmScript = process.env.npm_execpath
  if (!pnpmScript) throw new Error('Run the package build through pnpm')

  // Vite preserves its output directory. This private staging directory must
  // contain only this build's assets when it is copied into the CLI package.
  fs.rmSync(extensionOutDir, { recursive: true, force: true })
  await runCommand({
    command: process.execPath,
    args: [pnpmScript, 'build'],
    cwd: extensionDir,
    env: {
      ...process.env,
      PLAYWRITER_EXTENSION_DIST: extensionOutDirName,
      PLAYWRITER_OPEN_WELCOME_PAGE: '0',
      // `playwriter browser start` explicitly launches this build for Local automation.
      PLAYWRITER_AUTO_CONNECT_LOCAL: '1',
    },
  })

  fs.rmSync(bundledExtensionDir, { recursive: true, force: true })
  fs.mkdirSync(path.dirname(bundledExtensionDir), { recursive: true })
  fs.cpSync(extensionOutDir, bundledExtensionDir, { recursive: true })
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
