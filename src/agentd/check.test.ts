import { chmod, writeFile } from 'node:fs/promises'
import { type Server, createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { describe, expect, it } from 'vitest'
import { type DoctorCheck, type DoctorReport, diagnose } from '../core/doctor'
import { locateTmux } from '../core/tmux/tmux'
import { nodeHost } from '../core/tools'
import type { ToolName, ToolReport, ToolStatus } from '../core/tools/types'
import { tempDir, testSocket } from '../test/helpers'
import { OlderAgentdError, checkLocally, checkViaAgentd, formatChecks, readOverrides, summary, tmuxSelfTest } from './check'
import { Store } from './store'

function toolReport(found: Partial<Record<ToolName, string>>): ToolReport {
  const status = (tool: ToolName): ToolStatus => ({ tool, path: found[tool] ?? null, source: found[tool] ? 'shell' : null, version: found[tool] ? '1.0' : undefined, error: found[tool] ? undefined : `${tool} isn't installed`, searched: [] })
  return { tools: { tmux: status('tmux'), git: status('git'), claude: status('claude'), codex: status('codex'), agy: status('agy') }, shellPath: ['/usr/bin'], agentPath: '/usr/bin:/bin', scannedAt: 0 }
}

/** A stand-in agentd on a Unix socket: answers each request with `answer(type)`, as the UI protocol does. */
async function fakeAgentd(socket: string, answer: (type: string) => unknown): Promise<Server> {
  const server = createServer((connection) => {
    connection.write(JSON.stringify({ type: 'agents', agents: [] }) + '\n')
    createInterface({ input: connection }).on('line', (line) => {
      const request = JSON.parse(line) as { id: number; type: string }
      connection.write(JSON.stringify({ type: 'reply', id: request.id, result: answer(request.type) }) + '\n')
    })
  })
  await new Promise<void>((done) => server.listen(socket, done))
  return server
}

describe('the user check (I7)', () => {
  it('asks a running agentd for doctor and tools, and finds none when nothing listens', async () => {
    const dir = await tempDir('check')
    try {
      const socket = join(dir.path, 'ui.sock')
      expect(await checkViaAgentd(socket)).toBeUndefined()

      const tools = toolReport({ tmux: '/t/tmux', git: '/usr/bin/git', claude: '/c/claude' })
      const report = diagnose(tools, { claude: { state: 'signedIn' } })
      const asked: string[] = []
      const server = await fakeAgentd(socket, (type) => (asked.push(type), type === 'doctor' ? report : type === 'tools' ? tools : undefined))
      try {
        const result = await checkViaAgentd(socket)
        expect(result).toEqual({ report, tools, source: 'agentd' })
        expect(asked).toEqual(['doctor', 'tools'])
      } finally {
        server.close()
      }
    } finally {
      await dir.remove()
    }
  })

  it('tells an agentd from before I2 (empty answers) apart, so the checks run locally', async () => {
    const dir = await tempDir('check')
    const socket = join(dir.path, 'ui.sock')
    const server = await fakeAgentd(socket, () => undefined)
    try {
      await expect(checkViaAgentd(socket)).rejects.toBeInstanceOf(OlderAgentdError)
    } finally {
      server.close()
      await dir.remove()
    }
  })

  it("reads the tool paths set in HussHuss from agentd's store, and nothing without a store", async () => {
    const dir = await tempDir('check')
    try {
      expect(readOverrides(join(dir.path, 'none.db'))).toEqual({})
      const path = join(dir.path, 'husshuss.db')
      const store = Store.open(path)
      store.setToolOverride('codex', '/my/codex')
      store.close()
      expect(readOverrides(path)).toEqual({ codex: '/my/codex' })
    } finally {
      await dir.remove()
    }
  })

  it('runs the same discovery and doctor locally: your path for a CLI is used, and its sign-in checked', async () => {
    const dir = await tempDir('check')
    try {
      // A Claude Code that's signed out, set as your path for it.
      const claude = join(dir.path, 'claude')
      await writeFile(claude, '#!/bin/sh\n[ "$1" = auth ] && { echo \'{"loggedIn": false}\'; exit 1; }\necho "9.9.9 (Claude Code)"\n')
      await chmod(claude, 0o755)
      const result = await checkLocally({ host: nodeHost(), overrides: { claude }, bundledTmux: join(dir.path, 'no-tmux') })
      expect(result.source).toBe('local')
      expect(result.tools.tools.claude).toMatchObject({ path: claude, source: 'override', version: '9.9.9' })
      const signIn = result.report.checks.find((check) => check.id === 'claude-signin')!
      expect(signIn.status).toBe('missing')
      expect(signIn.actions).toContainEqual(expect.objectContaining({ kind: 'signIn', command: `'${claude}' auth login` }))
      expect(result.report.usable).not.toContain('claude')
    } finally {
      await dir.remove()
    }
  })

  it('prints each check with its fixes, and a summary like the setup screen', () => {
    const report: DoctorReport = diagnose(toolReport({ tmux: '/t/tmux' }), {}, { brew: '/opt/homebrew/bin/brew' })
    const lines = formatChecks(report.checks)
    expect(lines[0]).toBe('  PASS  tmux: 1.0 is at /t/tmux.')
    expect(lines).toContain('  FAIL  git: git isn\'t installed')
    expect(lines).toContain('        Install: xcode-select --install')
    expect(lines).toContain('        Install with Homebrew: brew install --cask codex')
    expect(lines).toContain('        Or set its path: HussHuss › Setup… › Choose path…')
    expect(summary(report)).toBe('Not ready: git, Claude Code, Codex, Antigravity.')

    const ready = diagnose(toolReport({ tmux: '/t/tmux', git: '/usr/bin/git', codex: '/c/codex' }), { codex: { state: 'signedIn' } })
    // Claude Code isn't needed once Codex works: an optional line that's missing is skipped, not failed.
    expect(formatChecks(ready.checks).find((line) => line.includes('Claude Code'))).toMatch(/^ {2}SKIP {2}Claude Code: /)
    expect(summary(ready)).toBe('Ready. You can start chats with Codex.')
    const broken: DoctorCheck = { id: 'tmux', title: 'tmux self-test', status: 'missing', message: 'x', required: true, actions: [] }
    expect(summary(ready, broken)).toBe('Not ready: tmux failed its self-test.')
  })

  it('skips the tmux self-test without a tmux', async () => {
    expect((await tmuxSelfTest(toolReport({}), '/nowhere')).status).toBe('missing')
  })

  it.skipIf(!locateTmux())('self-tests tmux on a throwaway server with the app config', async () => {
    const check = await tmuxSelfTest(toolReport({ tmux: locateTmux()! }), resolve('config/tmux.conf'), testSocket('selftest-'))
    expect(check).toMatchObject({ status: 'ok', title: 'tmux self-test' })
    expect(check.message).toContain('TERM=tmux-256color')
  })
})
