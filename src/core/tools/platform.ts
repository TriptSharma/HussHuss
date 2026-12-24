import { join } from 'node:path'
import type { ToolName } from './types'

// Everything about tool discovery that differs between operating systems. macOS is the only target now;
// Linux and Windows get their own `Platform` here later, and nothing else should need to change.

/** What discovery reads from the machine. Real in `nodeHost()` (./host.ts), faked in tests. */
export interface DiscoveryHost {
  home: string
  env: Record<string, string | undefined>
  /** The user's login shell from the account database, when `$SHELL` isn't set. */
  accountShell?: string
  /** A file (not a folder) the user can run. */
  isExecutable(path: string): boolean
  /** The names in a folder; [] when it doesn't exist. */
  listDir(path: string): string[]
  readFile(path: string): string | undefined
  /** Runs a program with no input. Resolves on exit or after `timeoutMs`, when it and its children are killed. */
  run(command: string, args: string[], options: { timeoutMs: number; env: Record<string, string> }): Promise<RunResult>
}

export interface RunResult {
  stdout: string
  /** What it printed to stderr; fakes may leave it out. */
  stderr?: string
  code: number | null
  timedOut: boolean
}

export interface Platform {
  /** Separates folders in PATH. */
  pathDelimiter: string
  /** The file name of a tool's executable: `codex`, or `codex.exe` on Windows. */
  executableName(tool: ToolName): string
  /** The folders tools are usually installed in, most likely first. */
  knownDirs(host: DiscoveryHost): string[]
  /** The system's own folders, searched last. */
  systemDirs(): string[]
  /** The user's login shell. */
  shell(host: DiscoveryHost): string
  /** Ways to run `script` in the user's login shell, tried in order: interactive first, since many people set PATH in .zshrc. */
  loginShellArgs(script: string): string[][]
  /** Arguments that make a tool print its version. */
  versionArgs(tool: ToolName): string[]
  /** A found executable that is only an installer placeholder, such as macOS's /usr/bin/git without the Command Line Tools. Returns why, or undefined. */
  placeholder(tool: ToolName, path: string, host: DiscoveryHost): Promise<string | undefined>
}

/** Version folders like `v20.11.1` (nvm) or `v22.3.0` (fnm), newest first; anything else last, in name order. */
export function newestFirst(names: string[]): string[] {
  const parse = (name: string) => name.match(/^v?(\d+)\.(\d+)\.(\d+)/)?.slice(1).map(Number)
  return [...names].sort((a, b) => {
    const [x, y] = [parse(a), parse(b)]
    if (!x || !y) return x ? -1 : y ? 1 : a.localeCompare(b)
    return y[0]! - x[0]! || y[1]! - x[1]! || y[2]! - x[2]!
  })
}

/** The bin folder of npm's global prefix, from `$NPM_CONFIG_PREFIX` or `prefix=` in ~/.npmrc. Running npm would need node on PATH, so it's read, not asked. */
export function npmPrefixBin(host: DiscoveryHost): string | undefined {
  const fromEnv = host.env.NPM_CONFIG_PREFIX ?? host.env.npm_config_prefix
  let prefix = fromEnv
  if (!prefix) {
    const line = (host.readFile(join(host.home, '.npmrc')) ?? '').split('\n').find((l) => /^\s*prefix\s*=/.test(l))
    prefix = line?.replace(/^\s*prefix\s*=\s*/, '').trim().replace(/^["']|["']$/g, '')
  }
  if (!prefix) return undefined
  prefix = prefix.replace(/^~(?=\/|$)/, host.home).replace(/\$\{?HOME\}?/g, host.home)
  return join(prefix, 'bin')
}

const darwin: Platform = {
  pathDelimiter: ':',
  executableName: (tool) => tool,
  knownDirs(host) {
    const home = host.home
    const nvm = join(host.env.NVM_DIR ?? join(home, '.nvm'), 'versions/node')
    // fnm keeps versions under $FNM_DIR, or ~/.local/share/fnm (newer), or ~/Library/Application Support/fnm (older, on macOS).
    const fnmRoots = [host.env.FNM_DIR, join(home, '.local/share/fnm'), join(home, 'Library/Application Support/fnm'), join(home, '.fnm')].filter((d): d is string => !!d)
    const fnm = fnmRoots.flatMap((root) => [
      join(root, 'aliases/default/bin'),
      ...newestFirst(host.listDir(join(root, 'node-versions'))).map((v) => join(root, 'node-versions', v, 'installation/bin')),
    ])
    const npmPrefix = npmPrefixBin(host)
    return [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      join(home, '.local/bin'),
      join(home, '.claude/local'),
      join(home, '.npm-global/bin'),
      ...(npmPrefix ? [npmPrefix] : []),
      join(host.env.VOLTA_HOME ?? join(home, '.volta'), 'bin'),
      // Every installed node, newest first: a CLI installed under an older one is still found.
      ...newestFirst(host.listDir(nvm)).map((v) => join(nvm, v, 'bin')),
      ...fnm,
      join(host.env.BUN_INSTALL ?? join(home, '.bun'), 'bin'),
    ]
  },
  systemDirs: () => ['/usr/bin', '/bin', '/usr/sbin', '/sbin'],
  shell: (host) => host.env.SHELL || host.accountShell || '/bin/zsh',
  loginShellArgs: (script) => [
    ['-l', '-i', '-c', script],
    ['-l', '-c', script],
  ],
  versionArgs: (tool) => (tool === 'tmux' ? ['-V'] : ['--version']),
  async placeholder(tool, path, host) {
    // /usr/bin/git is a stub until the Command Line Tools are installed; running it opens their installer.
    if (tool !== 'git' || path !== '/usr/bin/git') return undefined
    const tools = await host.run('/usr/bin/xcode-select', ['-p'], { timeoutMs: 3000, env: { PATH: '/usr/bin:/bin', HOME: host.home } })
    return tools.code === 0 ? undefined : "/usr/bin/git is macOS's placeholder until the Command Line Tools are installed (run `xcode-select --install`)"
  },
}

export function platformFor(os: NodeJS.Platform = process.platform): Platform {
  if (os === 'darwin') return darwin
  // Linux shares macOS's shape (POSIX shells, `:` in PATH); Homebrew folders simply won't exist. Windows needs its own.
  if (os === 'linux') return { ...darwin, placeholder: async () => undefined }
  throw new Error(`HussHuss can't look for tools on ${os} yet`)
}
