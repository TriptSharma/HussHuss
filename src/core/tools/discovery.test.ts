import { describe, expect, it } from 'vitest'
import { SHELL_PATH_SCRIPT, TOOL_LABEL, ToolDiscovery, agentPath, parseShellPath, parseVersion, readLoginShellPath, resolveTool } from './discovery'
import { runWithTimeout } from './host'
import { type DiscoveryHost, type RunResult, newestFirst, platformFor } from './platform'
import type { ToolName } from './types'

const HOME = '/Users/me'
const mac = platformFor('darwin')
const marked = (path: string) => `__HUSSHUSS_PATH_START__${path}__HUSSHUSS_PATH_END__`

interface Call {
  command: string
  args: string[]
  env: Record<string, string>
}

/** A machine with these executables and folders; `run` answers shells and `--version`. */
function fakeHost(options: { executables?: string[]; dirs?: Record<string, string[]>; files?: Record<string, string>; env?: Record<string, string>; run?: (call: Call) => RunResult | undefined } = {}) {
  const calls: Call[] = []
  const executables = new Set(options.executables ?? [])
  const host: DiscoveryHost = {
    home: HOME,
    env: { HOME, USER: 'me', SHELL: '/bin/zsh', ...options.env },
    isExecutable: (path) => executables.has(path),
    listDir: (path) => options.dirs?.[path] ?? [],
    readFile: (path) => options.files?.[path],
    async run(command, args, { env }) {
      const call = { command, args, env }
      calls.push(call)
      const answer = options.run?.(call)
      if (answer) return answer
      if (args[0] === '--version' || args[0] === '-V') return { stdout: `${command.split('/').pop()} 1.2.3\n`, code: 0, timedOut: false }
      return { stdout: '', code: 1, timedOut: false }
    },
  }
  return { host, calls, executables }
}

const shellSays = (path: string) => (call: Call) => (call.args.includes(SHELL_PATH_SCRIPT) ? { stdout: marked(path), code: 0, timedOut: false } : undefined)

const resolve = (tool: ToolName, executables: string[], input: Partial<Parameters<typeof resolveTool>[1]> = {}) =>
  resolveTool(tool, { shellDirs: ['/shell/bin'], knownDirs: ['/opt/homebrew/bin', `${HOME}/.local/bin`], systemDirs: ['/usr/bin'], ...input }, (p) => executables.includes(p), mac)

describe('resolveTool', () => {
  it('prefers override, then bundled, then the login shell PATH, then known folders, then the system', () => {
    const all = ['/custom/tmux', '/App/Resources/tmux', '/shell/bin/tmux', '/opt/homebrew/bin/tmux', '/usr/bin/tmux']
    const input = { override: '/custom/tmux', bundled: '/App/Resources/tmux' }
    expect(resolve('tmux', all, input)).toMatchObject({ path: '/custom/tmux', source: 'override', override: '/custom/tmux' })
    expect(resolve('tmux', all.slice(1), input)).toMatchObject({ path: '/App/Resources/tmux', source: 'bundled' })
    expect(resolve('tmux', all.slice(2), input)).toMatchObject({ path: '/shell/bin/tmux', source: 'shell' })
    expect(resolve('tmux', all.slice(3), input)).toMatchObject({ path: '/opt/homebrew/bin/tmux', source: 'known' })
    expect(resolve('tmux', all.slice(4), input)).toMatchObject({ path: '/usr/bin/tmux', source: 'known' })
    expect(resolve('tmux', [], input)).toMatchObject({ path: null, source: null })
  })

  it("says when your path isn't usable, and what it used instead", () => {
    const status = resolve('codex', [`${HOME}/.local/bin/codex`], { override: '/gone/codex' })
    expect(status).toMatchObject({ path: `${HOME}/.local/bin/codex`, source: 'known', override: '/gone/codex' })
    expect(status.error).toContain('/gone/codex')
    expect(status.error).toContain(`Using ${HOME}/.local/bin/codex instead`)
  })

  it('names the tool and every folder it looked in when the tool is missing', () => {
    const status = resolve('codex', [], { bundled: '/App/tmux' })
    expect(status.path).toBeNull()
    expect(status.searched).toEqual(['/shell/bin', '/opt/homebrew/bin', `${HOME}/.local/bin`, '/usr/bin'])
    expect(status.error).toMatch(/^Codex \(codex\) isn't installed/)
    for (const dir of status.searched) expect(status.error).toContain(dir)
    expect(status.error).toContain('/App/tmux')
  })

  it('labels a folder on both the shell PATH and the known list as the shell', () => {
    expect(resolve('git', ['/opt/homebrew/bin/git'], { shellDirs: ['/opt/homebrew/bin'] })).toMatchObject({ source: 'shell' })
  })
})

describe('known folders', () => {
  it('lists every nvm node, newest by version rather than by name', () => {
    expect(newestFirst(['v9.11.2', 'v20.11.1', 'v18.20.4', 'v20.9.0', 'system'])).toEqual(['v20.11.1', 'v20.9.0', 'v18.20.4', 'v9.11.2', 'system'])
    const nvm = `${HOME}/.nvm/versions/node`
    const { host } = fakeHost({ dirs: { [nvm]: ['v18.20.4', 'v20.11.1', 'v9.11.2'] } })
    const dirs = mac.knownDirs(host).filter((d) => d.startsWith(nvm))
    expect(dirs).toEqual([`${nvm}/v20.11.1/bin`, `${nvm}/v18.20.4/bin`, `${nvm}/v9.11.2/bin`])
  })

  it('includes Homebrew, ~/.local/bin, ~/.claude/local, npm, Volta, fnm and Bun folders, in that order', () => {
    const fnm = `${HOME}/.local/share/fnm`
    const { host } = fakeHost({ dirs: { [`${fnm}/node-versions`]: ['v22.1.0'] }, files: { [`${HOME}/.npmrc`]: 'color=false\nprefix = ~/.npm-packages\n' } })
    const dirs = mac.knownDirs(host)
    const order = ['/opt/homebrew/bin', '/usr/local/bin', `${HOME}/.local/bin`, `${HOME}/.claude/local`, `${HOME}/.npm-global/bin`, `${HOME}/.npm-packages/bin`, `${HOME}/.volta/bin`, `${fnm}/node-versions/v22.1.0/installation/bin`, `${HOME}/.bun/bin`]
    expect(order.map((d) => dirs.indexOf(d))).toEqual([...order.map((d) => dirs.indexOf(d))].sort((a, b) => a - b))
    expect(order.every((d) => dirs.includes(d))).toBe(true)
  })
})

describe('the login shell PATH', () => {
  it('reads PATH between the markers, ignoring what rc files print around it', () => {
    const noisy = `Last login: today\n\x1b[1mWelcome!\x1b[0m\n${marked('/a/bin::/b/bin:relative:/a/bin')}\nbye\n`
    expect(parseShellPath(noisy)).toEqual(['/a/bin', '/b/bin'])
    // An rc file that echoed the script first (set -x, a banner quoting it): the last pair wins.
    expect(parseShellPath(`${marked('/wrong')} ... ${marked('/right/bin')}`)).toEqual(['/right/bin'])
    expect(parseShellPath('no markers here')).toBeUndefined()
    expect(parseShellPath('__HUSSHUSS_PATH_START__/cut/off')).toBeUndefined()
  })

  it('runs your $SHELL as an interactive login shell, with a bare environment', async () => {
    const { host, calls } = fakeHost({ env: { SHELL: '/opt/homebrew/bin/fish' }, run: shellSays('/x/bin:/y/bin') })
    expect(await readLoginShellPath(host, mac)).toEqual({ path: ['/x/bin', '/y/bin'] })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ command: '/opt/homebrew/bin/fish', args: ['-l', '-i', '-c', SHELL_PATH_SCRIPT] })
    expect(calls[0]!.env).toMatchObject({ HOME, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' })
  })

  it('falls back to a non-interactive login shell when the interactive one hangs', async () => {
    const { host, calls } = fakeHost({
      run: (call) => (call.args.includes('-i') ? { stdout: 'prompt> ', code: null, timedOut: true } : call.args.includes(SHELL_PATH_SCRIPT) ? { stdout: marked('/login/bin'), code: 0, timedOut: false } : undefined),
    })
    expect(await readLoginShellPath(host, mac)).toEqual({ path: ['/login/bin'] })
    expect(calls.map((c) => c.args.slice(0, -1))).toEqual([['-l', '-i', '-c'], ['-l', '-c']])
  })

  it('keeps a PATH printed before the shell timed out or failed', async () => {
    const { host } = fakeHost({ run: () => ({ stdout: marked('/early/bin'), code: null, timedOut: true }) })
    expect(await readLoginShellPath(host, mac)).toEqual({ path: ['/early/bin'] })
  })

  it('says why when neither attempt prints a PATH', async () => {
    const { host } = fakeHost({ run: (call) => (call.args.includes('-i') ? { stdout: '', code: null, timedOut: true } : { stdout: 'oops', code: 2, timedOut: false }) })
    const result = await readLoginShellPath(host, mac, 5000)
    expect('error' in result && result.error).toBe("Couldn't read your login shell's PATH: `/bin/zsh -l -i -c` didn't finish in 5s; `/bin/zsh -l -c` printed no PATH (exit 2).")
  })

  it('uses the account shell when $SHELL is missing', () => {
    expect(mac.shell({ ...fakeHost().host, env: {}, accountShell: '/bin/bash' })).toBe('/bin/bash')
    expect(mac.shell({ ...fakeHost().host, env: {} })).toBe('/bin/zsh')
  })
})

describe('runWithTimeout', () => {
  it('kills a command that hangs, children included', async () => {
    const started = Date.now()
    const result = await runWithTimeout('/bin/sh', ['-c', 'printf partial; sleep 30'], { timeoutMs: 300, env: { PATH: '/usr/bin:/bin' } })
    expect(result).toMatchObject({ stdout: 'partial', timedOut: true })
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it("doesn't wait for a background job holding stdout open", async () => {
    const started = Date.now()
    const result = await runWithTimeout('/bin/sh', ['-c', '(sleep 30 &) ; printf done'], { timeoutMs: 10_000, env: { PATH: '/usr/bin:/bin' } })
    expect(result).toMatchObject({ stdout: 'done', code: 0, timedOut: false })
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it('reads the real login shell PATH', async () => {
    const { nodeHost } = await import('./host')
    const result = await readLoginShellPath(nodeHost(), platformFor())
    expect('path' in result && result.path).toContain('/usr/bin')
  })
})

describe('agentPath', () => {
  it("puts the found tools' folders first, then the shell PATH, then the system folders", () => {
    const nvm = `${HOME}/.nvm/versions/node/v20.11.1/bin`
    const tools = [
      { tool: 'codex' as const, path: `${nvm}/codex`, source: 'known' as const, searched: [] },
      { tool: 'git' as const, path: '/usr/bin/git', source: 'known' as const, searched: [] },
      { tool: 'claude' as const, path: null, source: null, searched: [] },
    ]
    expect(agentPath(tools, ['/opt/homebrew/bin', '/usr/bin'], mac)).toBe(`${nvm}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`)
  })
})

describe('agy', () => {
  it('is labelled, and found in ~/.local/bin (the install script) or Homebrew (the cask wrapper)', () => {
    expect(TOOL_LABEL.agy).toBe('Antigravity (agy)')
    expect(resolve('agy', [`${HOME}/.local/bin/agy`])).toMatchObject({ path: `${HOME}/.local/bin/agy`, source: 'known' })
    expect(resolve('agy', ['/opt/homebrew/bin/agy'])).toMatchObject({ path: '/opt/homebrew/bin/agy', source: 'known' })
    expect(resolve('agy', []).error).toMatch(/^Antigravity \(agy\) isn't installed/)
  })

  it("puts agy's folder with the agent CLIs, ahead of git's and tmux's", () => {
    const tools = [
      { tool: 'tmux' as const, path: '/opt/homebrew/bin/tmux', source: 'known' as const, searched: [] },
      { tool: 'agy' as const, path: `${HOME}/.local/bin/agy`, source: 'known' as const, searched: [] },
    ]
    expect(agentPath(tools, ['/usr/bin'], mac).split(':').slice(0, 2)).toEqual([`${HOME}/.local/bin`, '/opt/homebrew/bin'])
  })
})

describe('ToolDiscovery', () => {
  it('finds codex under nvm, gives it its node, and reports versions and sources', async () => {
    const nvm = `${HOME}/.nvm/versions/node`
    const { host, calls } = fakeHost({
      executables: ['/opt/homebrew/bin/tmux', `${nvm}/v18.20.4/bin/codex`, `${nvm}/v22.3.0/bin/claude`, `${nvm}/v18.20.4/bin/claude`, '/usr/bin/git'],
      dirs: { [nvm]: ['v18.20.4', 'v22.3.0'] },
      run: (call) => (call.command === '/usr/bin/xcode-select' ? { stdout: '/Library/Developer/CommandLineTools', code: 0, timedOut: false } : shellSays('/opt/homebrew/bin:/usr/bin:/bin')(call)),
    })
    const report = await new ToolDiscovery({ host, platform: mac, overrides: () => ({}) }).scan()
    expect(report.tools.tmux).toMatchObject({ path: '/opt/homebrew/bin/tmux', source: 'shell', version: '1.2.3' })
    expect(report.tools.claude).toMatchObject({ path: `${nvm}/v22.3.0/bin/claude`, source: 'known' })
    expect(report.tools.codex).toMatchObject({ path: `${nvm}/v18.20.4/bin/codex`, source: 'known' })
    expect(report.tools.git).toMatchObject({ path: '/usr/bin/git', source: 'shell' })
    expect(report.shellPath).toEqual(['/opt/homebrew/bin', '/usr/bin', '/bin'])
    expect(report.agentPath.split(':').slice(0, 3)).toEqual([`${nvm}/v22.3.0/bin`, `${nvm}/v18.20.4/bin`, '/opt/homebrew/bin'])
    // `codex --version` runs with codex's own node on PATH.
    expect(calls.find((c) => c.command.endsWith('/codex'))!.env.PATH).toBe(report.agentPath)
  })

  it('reads the login shell once, until a re-scan asks again', async () => {
    const { host, calls } = fakeHost({ run: shellSays('/x') })
    const discovery = new ToolDiscovery({ host, platform: mac, overrides: () => ({}) })
    await discovery.scan()
    await discovery.scan()
    expect(calls.filter((c) => c.args.includes(SHELL_PATH_SCRIPT))).toHaveLength(1)
    await discovery.scan({ refreshShell: true })
    expect(calls.filter((c) => c.args.includes(SHELL_PATH_SCRIPT))).toHaveLength(2)
  })

  it('offers a bundled tmux only for tmux, and only after your own path', async () => {
    const { host } = fakeHost({ executables: ['/App/Resources/tmux', '/opt/homebrew/bin/tmux', '/my/tmux'], run: shellSays('/opt/homebrew/bin') })
    let overrides: Partial<Record<ToolName, string>> = {}
    const discovery = new ToolDiscovery({ host, platform: mac, overrides: () => overrides, bundledTmux: '/App/Resources/tmux' })
    expect((await discovery.scan()).tools.tmux).toMatchObject({ path: '/App/Resources/tmux', source: 'bundled' })
    overrides = { tmux: '/my/tmux' }
    expect((await discovery.scan()).tools.tmux).toMatchObject({ path: '/my/tmux', source: 'override' })
  })

  it("treats macOS's placeholder git as missing until the Command Line Tools are installed", async () => {
    const { host } = fakeHost({ executables: ['/usr/bin/git'], run: (call) => (call.command === '/usr/bin/xcode-select' ? { stdout: '', code: 2, timedOut: false } : undefined) })
    const report = await new ToolDiscovery({ host, platform: mac, overrides: () => ({}) }).scan()
    expect(report.tools.git).toMatchObject({ path: null, source: null })
    expect(report.tools.git.error).toContain('xcode-select --install')
    expect(report.shellError).toMatch(/login shell/)
  })
})

describe('parseVersion', () => {
  it('takes the version number from the first line', () => {
    expect(parseVersion('tmux 3.5a\n')).toBe('3.5a')
    expect(parseVersion('2.1.331 (Claude Code)\n')).toBe('2.1.331')
    expect(parseVersion('codex-cli 0.173.0')).toBe('0.173.0')
    expect(parseVersion('git version 2.39.5 (Apple Git-154)')).toBe('2.39.5')
    expect(parseVersion('')).toBeUndefined()
  })
})
