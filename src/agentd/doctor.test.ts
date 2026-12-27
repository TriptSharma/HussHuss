import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { chmod, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { parseClaudeSignIn, parseCodexSignIn } from '../core/doctor'
import { TmuxServer } from '../core/tmux/server'
import { Tmux, locateTmux } from '../core/tmux/tmux'
import type { DiscoveryHost, RunResult } from '../core/tools'
import type { ToolName, ToolReport, ToolStatus } from '../core/tools/types'
import { UiClient } from '../core/ui-client'
import type { DoctorReport } from '../core/ui-protocol'
import { tempDir, waitUntil } from '../test/helpers'
import { Agentd } from './daemon'
import { AgentdDoctor, setupCommand } from './doctor'
import { Store } from './store'
import type { ToolsHost } from './tools'

const AGENT_PATH = '/opt/homebrew/bin:/usr/bin:/bin'

function toolReport(found: Partial<Record<ToolName, string>>, errors: Partial<Record<ToolName, string>> = {}): ToolReport {
  const status = (tool: ToolName): ToolStatus => ({ tool, path: found[tool] ?? null, source: found[tool] ? 'shell' : null, version: found[tool] ? '1.0' : undefined, error: errors[tool] ?? (found[tool] ? undefined : `${tool} isn't installed`), searched: [] })
  return { tools: { tmux: status('tmux'), git: status('git'), claude: status('claude'), codex: status('codex'), agy: status('agy') }, shellPath: AGENT_PATH.split(':'), agentPath: AGENT_PATH, scannedAt: 0 }
}

function fakeTools(report: ToolReport): ToolsHost & { rescans: number } {
  const tools = { rescans: 0, report: () => report, rescan: async () => (tools.rescans++, report), setOverride: async () => report }
  return tools
}

type Answer = Partial<RunResult> | 'hang'
/** A machine whose CLIs answer their sign-in check with `answers[path]`; records each call. */
function fakeHost(answers: Record<string, Answer>, executables: string[] = []) {
  const calls: { command: string; args: string[]; timeoutMs: number; env: Record<string, string> }[] = []
  const host: DiscoveryHost = {
    home: '/Users/me',
    env: { HOME: '/Users/me', USER: 'me', SHELL: '/bin/zsh', SECRET_TOKEN: 'x' },
    isExecutable: (path) => executables.includes(path),
    listDir: () => [],
    readFile: () => undefined,
    async run(command, args, { timeoutMs, env }) {
      calls.push({ command, args, timeoutMs, env })
      const answer = answers[command] ?? { code: 127 }
      if (answer === 'hang') return { stdout: '', code: null, timedOut: true }
      return { stdout: '', code: 0, timedOut: false, ...answer }
    },
  }
  return { host, calls }
}

const SIGNED_IN_CLAUDE: Answer = { stdout: '{"loggedIn": true, "authMethod": "claude.ai"}', code: 0 }
const SIGNED_OUT_CLAUDE: Answer = { stdout: '{"loggedIn": false, "authMethod": "none"}', code: 1 }
const SIGNED_IN_CODEX: Answer = { stderr: 'Logged in using ChatGPT\n', code: 0 }
const SIGNED_OUT_CODEX: Answer = { stderr: 'Not logged in\n', code: 1 }

const byID = (report: DoctorReport) => Object.fromEntries(report.checks.map((c) => [c.id, c]))
const BASE = { tmux: '/app/bin/tmux', git: '/usr/bin/git' }

describe('doctor', () => {
  it('no CLIs: not ready, both CLIs needed, with the official install commands', async () => {
    const { host, calls } = fakeHost({}, ['/opt/homebrew/bin/npm'])
    const report = await new AgentdDoctor(fakeTools(toolReport(BASE)), host).run()
    expect(report).toMatchObject({ ready: false, usable: [] })
    const checks = byID(report)
    expect(Object.keys(checks)).toEqual(['tmux', 'git', 'claude', 'codex', 'agy'])
    expect(checks.tmux).toMatchObject({ status: 'ok', required: true })
    expect(checks.claude).toMatchObject({ status: 'missing', required: true })
    expect(checks.claude!.message).toContain('at least one')
    expect(checks.claude!.actions.map((a) => ('command' in a ? a.command : a.kind))).toEqual(['curl -fsSL https://claude.ai/install.sh | bash', 'npm install -g @anthropic-ai/claude-code', 'choosePath'])
    expect(checks.codex!.actions.map((a) => ('command' in a ? a.command : a.kind))).toEqual(['curl -fsSL https://chatgpt.com/codex/install.sh | sh', 'npm install -g @openai/codex', 'choosePath'])
    expect(checks.agy!.actions.map((a) => ('command' in a ? a.command : a.kind))).toEqual(['curl -fsSL https://antigravity.google/cli/install.sh | bash', 'choosePath'])
    expect(calls).toEqual([]) // nothing to ask about sign-in
  })

  it('one CLI, signed out: not ready; Sign in runs that CLI by its path', async () => {
    const { host } = fakeHost({ '/Users/me/.local/bin/claude': SIGNED_OUT_CLAUDE })
    const report = await new AgentdDoctor(fakeTools(toolReport({ ...BASE, claude: '/Users/me/.local/bin/claude' })), host).run()
    expect(report).toMatchObject({ ready: false, usable: [] })
    const checks = byID(report)
    expect(checks.claude).toMatchObject({ status: 'ok', version: '1.0' })
    expect(checks['claude-signin']).toMatchObject({ status: 'missing', required: true, actions: [{ kind: 'signIn', id: 'sign-in', command: '/Users/me/.local/bin/claude auth login' }] })
    expect(checks.codex).toMatchObject({ status: 'missing', required: true })
  })

  it('one CLI signed in is enough: the other is optional, even signed out', async () => {
    const { host } = fakeHost({ '/c/claude': SIGNED_IN_CLAUDE, '/c/codex': SIGNED_OUT_CODEX })
    const report = await new AgentdDoctor(fakeTools(toolReport({ ...BASE, claude: '/c/claude', codex: '/c/codex' })), host).run()
    expect(report).toMatchObject({ ready: true, usable: ['claude'] })
    const checks = byID(report)
    expect(checks['claude-signin']).toMatchObject({ status: 'ok', message: 'Signed in (claude.ai).' })
    expect(checks['codex-signin']).toMatchObject({ status: 'missing', required: false, actions: [{ command: '/c/codex login' }] })

    const { host: onlyCodex } = fakeHost({ '/c/codex': SIGNED_IN_CODEX })
    const second = byID(await new AgentdDoctor(fakeTools(toolReport({ ...BASE, codex: '/c/codex' })), onlyCodex).run())
    expect(second.claude).toMatchObject({ status: 'missing', required: false })
    expect(second.claude!.message).toContain('Optional')
  })

  it('all good: every line passes', async () => {
    const { host, calls } = fakeHost({ '/c/claude': SIGNED_IN_CLAUDE, '/c/codex': SIGNED_IN_CODEX })
    const report = await new AgentdDoctor(fakeTools(toolReport({ ...BASE, claude: '/c/claude', codex: '/c/codex' })), host).run()
    expect(report).toMatchObject({ ready: true, usable: ['claude', 'codex'] })
    expect(report.checks.map((c) => `${c.id}:${c.status}`)).toEqual(['tmux:ok', 'git:ok', 'claude:ok', 'claude-signin:ok', 'codex:ok', 'codex-signin:ok', 'agy:missing'])
    expect(byID(report)['codex-signin']!.message).toBe('Signed in (Logged in using ChatGPT).')
    // Run with the agents' PATH and a time limit, and none of agentd's other environment.
    expect(calls.map((c) => [c.command, c.args])).toEqual([
      ['/c/claude', ['auth', 'status', '--json']],
      ['/c/codex', ['login', 'status']],
    ])
    for (const call of calls) {
      expect(call.timeoutMs).toBe(10_000)
      expect(call.env).toMatchObject({ PATH: AGENT_PATH, HOME: '/Users/me' })
      expect(call.env.SECRET_TOKEN).toBeUndefined()
    }
  })

  it('agy: installed is not enough, it needs a stored Gemini key (never `agy login`); the cask is offered with Homebrew', async () => {
    const agyHome = mkdtempSync(join(tmpdir(), 'agy-doctor-'))
    try {
      const { host, calls } = fakeHost({}, ['/opt/homebrew/bin/brew'])
      const doctor = new AgentdDoctor(fakeTools(toolReport({ ...BASE, agy: '/opt/homebrew/bin/agy' })), host, undefined, undefined, agyHome)
      let report = await doctor.run()
      expect(report).toMatchObject({ ready: false, usable: [] })
      expect(byID(report).agy).toMatchObject({ status: 'ok', required: true })
      const signin = byID(report)['agy-signin']!
      expect(signin).toMatchObject({ status: 'missing', required: true, actions: [{ kind: 'geminiKey', url: 'https://aistudio.google.com/apikey' }] })
      expect(calls).toEqual([]) // agy is never asked for its own login status
      await expect(doctor.command('agy-signin', 'gemini-key')).rejects.toThrow()

      report = await doctor.setGeminiKey('fake-key')
      expect(report).toMatchObject({ ready: true, usable: ['agy'] })
      expect(byID(report)['agy-signin']).toMatchObject({ status: 'ok', message: 'A Gemini API key is stored.' })
      expect(JSON.stringify(report)).not.toContain('fake-key')
      // With agy usable, the other CLIs are optional.
      expect(byID(report).claude).toMatchObject({ required: false })

      const { host: noAgy } = fakeHost({}, ['/opt/homebrew/bin/brew'])
      const missing = byID(await new AgentdDoctor(fakeTools(toolReport(BASE)), noAgy).run())
      expect(missing.agy!.actions.map((a) => ('command' in a ? a.command : a.kind))).toEqual(['curl -fsSL https://antigravity.google/cli/install.sh | bash', 'brew install --cask antigravity-cli', 'choosePath'])
    } finally {
      rmSync(agyHome, { recursive: true, force: true })
    }
  })

  it('needs tmux and git, whatever the CLIs: the git placeholder counts as missing', async () => {
    const { host } = fakeHost({ '/c/claude': SIGNED_IN_CLAUDE })
    const placeholder = "/usr/bin/git is macOS's placeholder until the Command Line Tools are installed (run `xcode-select --install`)"
    const report = await new AgentdDoctor(fakeTools(toolReport({ tmux: '/app/bin/tmux', claude: '/c/claude' }, { git: placeholder })), host).run()
    expect(report).toMatchObject({ ready: false, usable: ['claude'] })
    expect(byID(report).git).toMatchObject({ status: 'missing', message: placeholder, actions: [{ kind: 'install', command: 'xcode-select --install' }, { kind: 'choosePath' }] })
  })

  it("checks and signs in to Codex in HussHuss's own Codex folder, not the user's ~/.codex (T46)", async () => {
    const { host, calls } = fakeHost({ '/c/codex': SIGNED_OUT_CODEX })
    const home = '/Users/me/Library/Application Support/HussHuss/codex'
    const report = await new AgentdDoctor(fakeTools(toolReport({ ...BASE, codex: '/c/codex' })), host, undefined, home).run()
    expect(calls[0]).toMatchObject({ command: '/c/codex', args: ['login', 'status'], env: { CODEX_HOME: home } })
    expect(byID(report)['codex-signin']!.actions).toMatchObject([{ command: `CODEX_HOME='${home}' /c/codex login` }])
  })

  it("a sign-in check that hangs is a warning, and doesn't block the CLI", async () => {
    const { host } = fakeHost({ '/c/claude': 'hang' })
    const report = await new AgentdDoctor(fakeTools(toolReport({ ...BASE, claude: '/c/claude' })), host).run()
    expect(report).toMatchObject({ ready: true, usable: ['claude'] })
    expect(byID(report)['claude-signin']).toMatchObject({ status: 'warning' })
    expect(byID(report)['claude-signin']!.message).toContain("didn't answer in time")
  })

  it('Check again rescans; only commands it offered can be run', async () => {
    const tools = fakeTools(toolReport(BASE))
    const doctor = new AgentdDoctor(tools, fakeHost({}).host)
    await doctor.run(true)
    expect(tools.rescans).toBe(1)
    expect(await doctor.command('claude', 'install')).toBe('curl -fsSL https://claude.ai/install.sh | bash')
    await expect(doctor.command('git', 'install')).rejects.toThrow('no command install for git') // git is there: nothing to install
    await expect(doctor.command('claude', 'choose-path')).rejects.toThrow()
    await expect(doctor.command('claude', 'rm -rf /')).rejects.toThrow()
  })

  it('offers a CLI’s update once a check finds a newer version, and drops it after a rescan finds it installed', async () => {
    const report = toolReport({ ...BASE, claude: '/opt/homebrew/bin/claude', codex: '/n/bin/codex', agy: '/Users/me/.local/bin/agy' })
    report.tools.claude.version = '1.0.0'
    report.tools.codex.version = '1.0.0'
    const tools = fakeTools(report)
    const doctor = new AgentdDoctor(tools, fakeHost({ '/opt/homebrew/bin/claude': SIGNED_IN_CLAUDE }).host)
    doctor.realPath = (path) => ({ '/opt/homebrew/bin/claude': '/opt/homebrew/Caskroom/claude-code/1.0/claude', '/n/bin/codex': '/n/lib/node_modules/@openai/codex/bin/codex.js' })[path] ?? path
    const asked: string[] = []
    const fetcher = (async (url: string) => {
      asked.push(url)
      if (url.includes('codex')) throw new TypeError('fetch failed') // offline: skipped quietly
      return new Response(JSON.stringify({ version: '1.2.0' }))
    }) as typeof fetch
    expect(await doctor.updates(true, fetcher)).toEqual([{ cli: 'claude', current: '1.0.0', latest: '1.2.0', command: 'brew upgrade --cask claude-code' }])
    // agy's own installer has no latest version to read: it isn't looked up.
    expect(asked).toEqual(['https://formulae.brew.sh/api/cask/claude-code.json', 'https://registry.npmjs.org/@openai/codex/latest'])
    const line = byID(await doctor.run())['claude']!
    expect(line.actions[0]).toEqual({ kind: 'update', id: 'update', label: 'Update to 1.2.0', command: 'brew upgrade --cask claude-code' })
    expect(await doctor.command('claude', 'update')).toBe('brew upgrade --cask claude-code')
    report.tools.claude.version = '1.2.0'
    expect(await doctor.updates()).toEqual([])
    expect(byID(await doctor.run(true))['claude']!.actions.map((a) => a.kind)).toEqual(['choosePath'])
  })

  it('reads each CLI’s sign-in output', () => {
    expect(parseClaudeSignIn({ stdout: 'noise\n{"loggedIn": true}', code: 0, timedOut: false })).toEqual({ state: 'signedIn' })
    expect(parseClaudeSignIn({ stdout: 'error: unknown command auth', code: 1, timedOut: false }).state).toBe('unknown')
    expect(parseCodexSignIn({ stdout: '', stderr: 'Not logged in', code: 1, timedOut: false })).toEqual({ state: 'signedOut' })
    expect(parseCodexSignIn({ stdout: '', stderr: 'error: config', code: 2, timedOut: false }).state).toBe('unknown')
  })

  it('a setup terminal runs the command in a login shell and says how it went', async () => {
    const run = (command: string) => promisify(execFile)(setupCommand('/bin/sh', command)[0]!, setupCommand('/bin/sh', command).slice(1), { env: { PATH: '/usr/bin:/bin', HOME: '/tmp' } })
    expect((await run(`echo "it's ok" | cat`)).stdout).toBe("it's ok\n\nFinished. Go back to HussHuss and click Check again.\n")
    expect((await run('exit 3')).stdout).toBe('\nExited with status 3.\n')
  })
})

describe('doctor over the UI protocol', () => {
  it.skipIf(!locateTmux())('runs a fix in a tmux window the terminal view shows, and closes it', async () => {
    const dir = await tempDir('agentd doctor')
    // A signed-out "claude" whose sign-in prints a marker.
    const claude = join(dir.path, 'claude')
    await writeFile(claude, '#!/bin/sh\nif [ "$1" = auth ] && [ "$2" = status ]; then echo \'{"loggedIn": false}\'; exit 1; fi\necho "SIGNIN-$1-$2-OK"\n')
    await chmod(claude, 0o755)
    const report = toolReport({ ...BASE, claude })
    const { host } = fakeHost({ [claude]: SIGNED_OUT_CLAUDE })
    host.env = { HOME: dir.path, SHELL: '/bin/sh' } // no rc files of yours in the test's shell
    host.home = dir.path
    const tmux = new TmuxServer(new Tmux(resolve(__dirname, '../../config/tmux.conf'), `husshuss-test-${randomUUID().slice(0, 8)}`))
    const tools = fakeTools(report)
    const agentd = new Agentd({ adapters: {}, stamp: 's', onQuit: () => undefined, store: Store.open(':memory:'), tmux, tools, doctor: new AgentdDoctor(tools, host) })
    await agentd.listen(join(dir.path, 'ui.sock'))
    let screen = ''
    const client = await UiClient.connect(join(dir.path, 'ui.sock'), {
      agents: () => undefined,
      backlog: () => undefined,
      entry: () => undefined,
      terminal: (_, data) => (screen += Buffer.from(data, 'base64').toString()),
      closed: () => undefined,
    })

    const doctor = (await client.call({ type: 'doctor' })) as DoctorReport
    expect(doctor.ready).toBe(false)
    const { terminal } = (await client.call({ type: 'runFix', check: 'claude-signin', action: 'sign-in' })) as { terminal: string }
    expect(terminal).toBe('setup-claude-signin-sign-in')
    await client.call({ type: 'openTerminal', agent: terminal, cols: 80, rows: 24 })
    // Under the test's 20 s, so a timeout says what the window holds: it passes in 0.3 s locally but has timed out on CI.
    await waitUntil('sign-in ran', () => screen.includes('SIGNIN-auth-login-OK') && screen.includes('Finished.'), 15_000).catch(async (error: Error) => {
      const window = (await tmux.windows()).find((w) => w.agentID === terminal)?.id
      const state = window ? await tmux.tmux.run(['display', '-p', '-t', window, '#{pane_dead} #{pane_dead_status} #{pane_current_command}']).catch(String) : 'no window'
      const pane = window ? await tmux.tmux.run(['capture-pane', '-p', '-t', window]).catch(String) : ''
      throw new Error(`${error.message}\npane (dead, status, command): ${state}\npane:\n${pane}\nview:\n${JSON.stringify(screen)}`)
    })
    // Running it again replaces its window rather than adding one.
    await client.call({ type: 'closeTerminal', agent: terminal })
    await client.call({ type: 'runFix', check: 'claude-signin', action: 'sign-in' })
    expect((await tmux.windows()).filter((w) => w.agentID === terminal)).toHaveLength(1)
    await expect(client.call({ type: 'runFix', check: 'claude-signin', action: 'nope' })).rejects.toThrow()

    await client.call({ type: 'closeSetup' })
    expect((await tmux.windows()).some((w) => w.agentID?.startsWith('setup-'))).toBe(false)
    await expect(client.call({ type: 'openTerminal', agent: terminal, cols: 80, rows: 24 })).rejects.toMatchObject({ code: 'notSupported' })

    await agentd.close()
    client.close()
    await tmux.kill()
    await dir.remove()
  })
})
