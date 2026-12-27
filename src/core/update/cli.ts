import type { AgentCli } from '../doctor'
import { isNewer } from './version'

// Updates of the agent CLIs (I5): how each was installed decides where its latest version is read and which of its
// own commands updates it. The updater looks at start, every 12 hours and from the menu; a fix runs the command in a
// setup terminal. No Node imports: the renderer shares the types.

/** How a CLI was installed, read from where its executable really is (symlinks followed). */
export type CliInstall =
  | { kind: 'npm'; package: string }
  | { kind: 'brew'; token: string; cask: boolean }
  /** Its own installer: Claude Code's (`claude update`) or Codex's standalone one (`codex update`), with the Codex home it lives in. */
  | { kind: 'native'; codexHome?: string }

/** A CLI with a newer version than the one installed. */
export interface CliUpdate {
  cli: AgentCli
  current: string
  latest: string
  /** The CLI's own update command, as it was installed. */
  command: string
}

export const NPM_PACKAGE: Partial<Record<AgentCli, string>> = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex' }

/**
 * The install method, from the executable's real path; undefined when it can't be told, or when there's no reliable
 * latest version to compare with: agy's own installer has none published (it updates itself in the background).
 */
export function cliInstall(cli: AgentCli, realPath: string): CliInstall | undefined {
  const brew = /\/(Caskroom|Cellar)\/([^/]+)\//.exec(realPath)
  if (brew) return { kind: 'brew', token: brew[2]!, cask: brew[1] === 'Caskroom' }
  const pkg = NPM_PACKAGE[cli]
  if (pkg && realPath.includes(`/node_modules/${pkg}/`)) return { kind: 'npm', package: pkg }
  // Claude Code's installer keeps versions in ~/.local/share/claude/versions; its older local install is ~/.claude/local.
  if (cli === 'claude' && /\/claude\/versions\/|\/\.claude\/local\//.test(realPath)) return { kind: 'native' }
  // Codex's install.sh: <CODEX_HOME>/packages/standalone/releases/<version>/codex.
  const codex = /^(.*)\/packages\/standalone\/releases\//.exec(realPath)
  if (cli === 'codex' && codex) return { kind: 'native', codexHome: codex[1] }
  return undefined
}

/** Where the latest version is read: Homebrew's API for Homebrew, else npm's registry, which every Claude Code and Codex release is published to. */
export function latestUrl(cli: AgentCli, install: CliInstall): string | undefined {
  if (install.kind === 'brew') return `https://formulae.brew.sh/api/${install.cask ? 'cask' : 'formula'}/${encodeURIComponent(install.token)}.json`
  const pkg = install.kind === 'npm' ? install.package : NPM_PACKAGE[cli]
  return pkg && `https://registry.npmjs.org/${pkg}/latest`
}

/** The version in `latestUrl`'s answer: npm's `version`, a cask's `version` (like "1.6.4,4620199824064512") or a formula's `versions.stable`. */
export function readLatest(install: CliInstall, body: unknown): string | undefined {
  const answer = body as { version?: unknown; versions?: { stable?: unknown } } | undefined
  const raw = install.kind === 'brew' && !install.cask ? answer?.versions?.stable : answer?.version
  return typeof raw === 'string' ? raw.split(',')[0]!.trim() || undefined : undefined
}

/** One shell word, as in src/core/doctor.ts. */
const shellWord = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`)

/** The official update command for how it was installed. `path` is the CLI found, for the native updaters. */
export function updateCommand(cli: AgentCli, path: string, install: CliInstall): string {
  if (install.kind === 'brew') return `brew upgrade ${install.cask ? '--cask ' : ''}${shellWord(install.token)}`
  if (install.kind === 'npm') return `npm install -g ${install.package}@latest`
  // Codex's updater installs into its CODEX_HOME: name the user's, not the one HussHuss gives its agents (T46).
  const env = install.codexHome ? `CODEX_HOME=${shellWord(install.codexHome)} ` : ''
  return `${env}${shellWord(path)} update`
}

/** The update, when `latest` is newer than `current` (both semver; anything else never counts). */
export function cliUpdate(cli: AgentCli, current: string | undefined, latest: string | undefined, command: string): CliUpdate | undefined {
  return current && latest && isNewer(latest, current) ? { cli, current, latest, command } : undefined
}
