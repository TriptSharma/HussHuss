import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { toolSearchPath } from '../core/tools/current'

/** Apple's own git, python3, make and clang, run directly rather than through their launchers in /usr/bin. */
export const developerTools = ['/Library/Developer/CommandLineTools/usr/bin', '/Applications/Xcode.app/Contents/Developer/usr/bin']
  .find(dir => existsSync(join(dir, 'git')))

// Only exact, argument-bounded invocations bypass approval. Never evaluate these through a shell.
function inspection(command: string): string[] | undefined {
  if (command === 'pwd') return ['/bin/pwd']
  if (command === 'cat package.json') return ['/bin/cat', 'package.json']
  if (['ls', 'ls -l', 'ls -a', 'ls -la', 'ls -al'].includes(command)) return ['/bin/ls', ...command.split(' ').slice(1)]
  if (developerTools && ['git status', 'git status --short', 'git diff', 'git diff --stat'].includes(command)) {
    const [, action, ...args] = command.split(' ')
    return [join(developerTools, 'git'), '--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
      action!, '--ignore-submodules=all', ...(action === 'diff' ? ['--no-ext-diff', '--no-textconv'] : []), ...args]
  }
}

export function commandPlan(command: string) {
  if (process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec')) throw new Error('Managed commands require the macOS sandbox')
  if (/^\s*(?:\/usr\/bin\/)?(?:sudo|su|doas)(?:\s|$)/.test(command)) throw new Error('Privilege escalation is disabled for managed commands')
  const direct = inspection(command)
  return {
    argv: direct ?? ['/bin/zsh', '-f', '-c', command],
    approval: !direct,
    summary: 'to change or delete workspace files in the macOS sandbox',
  }
}

// Paths are sandbox parameters, never interpolated into Seatbelt source. Deny by default,
// including networking, access to other processes and IPC with services such as Keychain.
const base = String.raw`
(version 1)
(deny default)
(import "dyld-support.sb")
(allow sysctl-read file-map-executable file-read-metadata)
(allow signal (target same-sandbox))
(allow file-read* (subpath (param "WORK")) (subpath (param "GIT"))
  (subpath "/System") (subpath "/bin") (subpath "/sbin") (subpath "/usr/bin") (subpath "/usr/lib") (subpath "/usr/libexec") (subpath "/usr/share")
  (subpath "/usr/sbin") (subpath "/usr/local/bin") (subpath "/usr/local/lib") (subpath "/usr/local/share")
  (subpath "/opt/homebrew/bin") (subpath "/opt/homebrew/sbin") (subpath "/opt/homebrew/opt") (subpath "/opt/homebrew/Cellar") (subpath "/opt/homebrew/lib") (subpath "/opt/homebrew/share")
  (subpath "/Library/Developer") (subpath "/Applications/Xcode.app") (subpath "/Library/Frameworks/Python.framework") (subpath "/Library/Java")
  (subpath "/private/var/select") (literal "/private/etc/zshenv") (literal "/private/etc/shells")
  (regex #"^/opt/homebrew/etc/openssl@[^/]+/openssl\.cnf$")
  (literal "/dev/urandom") (literal "/dev/random")
  ; /usr/bin/git, python3, make and clang look up the real tool: that you accepted Xcode's license, and the paths found before
  (literal "/Library/Preferences/com.apple.dt.Xcode.plist") (regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db$"))
; the folder above, and your user name
(allow mach-lookup (global-name "com.apple.bsd.dirhelper") (global-name "com.apple.system.opendirectoryd.libinfo"))
(allow file-read* file-write* (literal "/dev/null") (subpath (param "TEMP")))
`
const writable = String.raw`
(allow process-exec process-fork)
(allow file-write* (subpath (param "WORK")))
; What the project installed in your own folder, which a new worktree doesn't have.
(allow file-read* (regex (string-append "^" (regex-quote (param "REPO")) "/(.*/)?(node_modules|\\.venv|venv|vendor|Pods)(/|$)")))
; Tests start servers and terminals of their own. Sockets anywhere else, such as your tmux's or agentd's, would lead out of the sandbox.
(allow system-socket (socket-domain AF_UNIX))
(allow network-bind (local unix-socket (subpath (param "TEMP"))))
(allow network-outbound (remote unix-socket (subpath (param "TEMP"))))
(allow pseudo-tty)
(allow file-read* (literal "/dev")) ; how a terminal finds its own name
(allow file-read* file-write* file-ioctl (literal "/dev/ptmx") (literal "/dev/tty"))
(allow file-read* file-write* file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))
`
const readonly = '(allow process-exec (literal (param "BIN")))'
// Only a single explicit UI answer can enable outbound TCP and DNS.
const outbound = `
(allow network-outbound (remote tcp))
(allow network-outbound (literal "/private/var/run/mDNSResponder")) ; looks up names
(allow mach-lookup (global-name "com.apple.dnssd.service") (global-name "com.apple.trustd.agent")) ; and checks certificates
(allow file-read* (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf"))
`
const protectedPaths = String.raw`
(deny process-exec (regex #"/(sudo|su|doas|osascript|security|launchctl|open)$"))
(deny file-write* (regex #"/(\.git|\.agents|\.codex|\.claude)(/|$)"))
`
// Commits, branches, merges and rebases, in this worktree only. The denied paths decide which config and hooks
// git uses, so changing them would run code outside the sandbox the next time agentd or the user runs git here.
// OWN itself is denied too: it can't be swapped for a folder prepared elsewhere.
const gitWrites = `
(define (git path) (string-append (param "GIT") path))
(define (own path) (string-append (param "OWN") path))
(allow file-write* (subpath (git "/objects")) (subpath (git "/refs")) (subpath (git "/logs"))
  (literal (git "/packed-refs")) (literal (git "/packed-refs.lock")) (literal (git "/packed-refs.new")) (subpath (param "OWN")))
(deny file-write* (literal (param "OWN")) (literal (own "/commondir")) (literal (own "/gitdir")) (literal (own "/config")) (literal (own "/config.worktree"))
  (subpath (own "/hooks")) (subpath (own "/info")) (subpath (own "/modules")) (subpath (own "/worktrees")))
`
// Certificate authorities, which HTTPS needs, are public though they end in .pem.
const secrets = String.raw`
(deny file-read* file-write* (require-all (require-not (regex #"/cacert\.pem$"))
  (regex #"/(\.env([.][^/]*)?|\.ssh|\.claude|\.codex|\.gemini|\.antigravity|\.bash_history|\.zsh_history|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.config|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.credentials|credentials\.json|secrets?\.json|gemini-api-key|id_(rsa|ecdsa|ed25519)|[^/]+\.(pem|key|p12|pfx|keychain-db))(/|$)")))
(allow file-read* (subpath "/private/etc/ssl") (subpath "/opt/homebrew/etc/ca-certificates") (regex #"^/opt/homebrew/etc/openssl@[^/]+/cert\.pem$"))
`
// On a disk of its own (temp-disk.ts), the temp folder may hold anything, such as git repositories or a test's made-up .env.
// macOS can't move files to or from another disk, only copy them, and each file copied goes through the rules above: the
// project's secrets don't come in, and no repository goes out. In the project, its config would run outside the sandbox
// the next time agentd or the user runs git.
const tempDisk = '(allow file-read* file-write* (subpath (param "TEMP"))) (deny file-write-unlink (literal (param "TEMP")))'

// Where version managers keep the tools they install, read-only: the folder in your home, and the variable that points
// the tool to it, since a command's own home is its temp folder. Left out are the ones that hold logins, such as ~/.cargo itself.
const TOOLCHAINS: [folder: string, variable?: string][] = [
  ['.nvm', 'NVM_DIR'], ['.volta', 'VOLTA_HOME'], ['.local/share/fnm'], ['.asdf', 'ASDF_DATA_DIR'], ['.local/share/mise', 'MISE_DATA_DIR'],
  ['.pyenv', 'PYENV_ROOT'], ['.local/share/uv'], ['.local/bin'], ['.rbenv', 'RBENV_ROOT'], ['.rustup', 'RUSTUP_HOME'], ['.cargo/bin'],
  ['go/bin'], ['.bun/bin'], ['.deno/bin'], ['.sdkman/candidates'], ['Library/Android/sdk', 'ANDROID_HOME'],
]
const FIXED_PATH = [developerTools, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].filter((dir) => dir !== undefined)

export type CommandPlan = ReturnType<typeof commandPlan> & { network?: boolean }

/** Where git keeps this checkout's own state (index, HEAD): `.git`, or a linked worktree's folder in it, found by its link back. */
function ownGitFolder(git: string, work: string): string | undefined {
  if (work === dirname(git)) return git
  const linked = join(git, 'worktrees')
  if (!existsSync(linked)) return undefined
  return readdirSync(linked).map((name) => join(linked, name)).find((folder) => {
    try {
      return realpathSync(dirname(resolve(folder, readFileSync(join(folder, 'gitdir'), 'utf8').trim()))) === work
    } catch {
      return false // its worktree is gone
    }
  })
}

/** `gitConfig`: settings git gets from outside, since it can't read `~/.gitconfig` here. */
export function sandboxCommand(plan: CommandPlan, cwd: string, temp: string, repo?: string, gitConfig: Record<string, string> = {}) {
  const work = realpathSync(cwd)
  if (cwd !== work) throw new Error('Workspace path changed before execution')
  const home = realpathSync(homedir())
  if ([home, realpathSync(tmpdir()), '/private/tmp', '/private', '/Users'].some(root => root === work || root.startsWith(work + '/')) || work === '/')
    throw new Error('Choose a dedicated project folder for managed commands')
  // Use the project recorded by agentd, never a path taken from the worktree’s .git file.
  const git = repo ? join(realpathSync(repo), '.git') : join(work, '.git')
  const own = plan.approval ? ownGitFolder(git, work) : undefined
  const apart = statSync(temp).dev !== statSync(work).dev
  const tools = TOOLCHAINS.filter(([folder]) => existsSync(join(home, folder))).map(([folder, variable]) => ({ path: realpathSync(join(home, folder)), variable }))
  const yours = toolSearchPath().split(':').filter((dir) => [...tools.map(({ path }) => path), '/Library/Frameworks/Python.framework', '/Library/Java', '/opt/homebrew/opt'].some((root) => dir === root || dir.startsWith(root + '/')))
  const profile = base + (plan.approval ? writable + tools.map((_, i) => `(allow file-read* (subpath (param "TOOL${i}")))\n`).join('') : readonly)
    + (plan.approval && plan.network ? outbound : '') + protectedPaths + (own ? gitWrites : '') + secrets + (plan.approval && apart ? tempDisk : '')
  // Both would write outside what gitWrites allows: a cleanup of the whole repository, and a new branch's upstream in .git/config.
  const config = Object.entries({ ...gitConfig, 'gc.auto': '0', 'branch.autoSetupMerge': 'false' })
  return {
    cwd: work,
    argv: ['/usr/bin/sandbox-exec', '-D', 'WORK=' + work, '-D', 'GIT=' + git, '-D', 'OWN=' + (own ?? ''), '-D', 'REPO=' + dirname(git), '-D', 'TEMP=' + temp,
      ...tools.flatMap(({ path }, i) => ['-D', `TOOL${i}=${path}`]),
      '-D', 'BIN=' + plan.argv[0], '-p', profile, ...plan.argv],
    env: {
      HOME: temp, TMPDIR: temp, TMPPREFIX: join(temp, 'zsh'), TMUX_TMPDIR: temp, LANG: 'en_US.UTF-8', SHELL: '/bin/zsh', TERM: 'xterm-256color',
      ...Object.fromEntries(tools.flatMap(({ path, variable }) => (variable ? [[variable, path]] : []))),
      PATH: [...new Set([...yours, ...FIXED_PATH])].join(':'), // yours first, in your order, so an agent gets the versions you use
      GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: String(config.length),
      ...Object.fromEntries(config.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])),
    },
  }
}
