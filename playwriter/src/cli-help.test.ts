// Verifies CLI subprocess behavior and error output.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { describe, expect, test } from 'vitest'
import { createRequire } from 'node:module'

const execFileAsync = promisify(execFile)
const currentDir = path.dirname(fileURLToPath(import.meta.url))
const playwriterDir = path.resolve(currentDir, '..')
const viteNodeBinary = createRequire(import.meta.url).resolve('vite-node/cli')

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(process.execPath, [viteNodeBinary, 'src/cli.ts', ...args], {
    cwd: playwriterDir,
    env: process.env,
  })
}

describe('playwriter cli help', () => {
  test('MCP exits cleanly when the client closes stdin after a ping', async () => {
    const port = 19995
    const { startPlayWriterCDPRelayServer } = await import('./cdp-relay.js')
    const server = await startPlayWriterCDPRelayServer({ port })
    try {
      const child = spawn(process.execPath, [viteNodeBinary, 'src/cli.ts', '--host', `http://127.0.0.1:${port}`], {
        cwd: playwriterDir,
        windowsHide: true,
        timeout: 15_000,
      })
      const closed = once(child, 'close')
      let stdout = ''
      let stderr = ''
      child.stderr.on('data', (chunk) => (stderr += chunk))
      child.stdout.on('data', (chunk) => {
        stdout += chunk
        if (stdout.includes('\n')) child.stdin.end()
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n')
      expect(await closed, stderr).toEqual([0, null])
      expect(JSON.parse(stdout)).toMatchObject({ id: 1, result: {} })
    } finally {
      server.close()
    }
  }, 30_000)

  test('renders root help without crashing', async () => {
    const { stdout, stderr } = await runCli(['--help'])

    expect(stdout).toContain('playwriter')
    expect(stdout).toContain('serve')
    expect(stderr).toBe('')
  }, 30000)

  test('renders serve help without crashing', async () => {
    const { stdout, stderr } = await runCli(['serve', '--help'])

    expect(stdout).toContain('Start the relay server on this machine')
    expect(stdout).toContain('--replace')
    expect(stderr).toBe('')
  }, 30000)

  test('unknown command exits with code 1', async () => {
    try {
      await runCli(['run'])
      expect.unreachable('should have thrown')
    } catch (error: any) {
      expect(error.code).toBe(1)
      expect(error.stderr).toContain('Unknown command: run')
      expect(error.stderr).toContain('playwriter --help')
    }
  }, 30000)

  test('unknown subcommand exits with code 1', async () => {
    try {
      await runCli(['session', 'nonexistent'])
      expect.unreachable('should have thrown')
    } catch (error: any) {
      expect(error.code).toBe(1)
      expect(error.stdout).toContain('Unknown command: session nonexistent')
      expect(error.stdout).toContain('session new')
    }
  }, 30000)

  test('reports a structured error when no extension is connected', async () => {
    const port = 19995
    const { startPlayWriterCDPRelayServer } = await import('./cdp-relay.js')
    const server = await startPlayWriterCDPRelayServer({ port })

    try {
      const emptyHome = path.join(playwriterDir, 'tmp', 'missing-home')
      await execFileAsync(
        process.execPath,
        [viteNodeBinary, 'src/cli.ts', 'session', 'new', '--host', `http://127.0.0.1:${port}`],
        {
          cwd: playwriterDir,
          env: {
            ...process.env,
            HOME: emptyHome,
            USERPROFILE: emptyHome,
            PLAYWRITER_API_KEY: '',
            PLAYWRITER_CLOUD_TOKEN: '',
          },
        },
      )
      expect.unreachable('should have thrown')
    } catch (error) {
      expect(error).toMatchObject({
        code: 1,
        stderr: expect.stringContaining('ERROR code=extension_not_connected'),
      })
      expect((error as { stderr: string }).stderr).toContain('chromewebstore.google.com/detail/playwriter')
    } finally {
      server.close()
    }
  }, 30000)
})
