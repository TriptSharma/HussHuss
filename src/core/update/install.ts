import { execFile, spawn } from 'node:child_process'
import { constants, openSync } from 'node:fs'
import { access, mkdir, mkdtemp, readdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { APP_NAME } from '../identity'

// Putting a verified release in place on macOS (I5, docs/PLATFORMS.md §3.4): unpack into a staging folder
// beside the installed app (same volume, so the swap is two renames), check its signature, then a detached
// /bin/sh helper swaps the bundles once the app has quit and opens the new one. Helpers still running from
// the old copy (agentd, runners, MCP shims) keep it alive: it's kept until none is left.
//
// Layout, in the folder holding HussHuss.app:
//   .husshuss-update/stage-XXXXXX/HussHuss.app   the unpacked, checked release
//   .husshuss-update/old-<unix seconds>          a replaced copy, until no helper from it runs

export const APP_BUNDLE = `${APP_NAME}.app`
export const UPDATE_FOLDER = '.husshuss-update'

export class InstallError extends Error {
  override readonly name = 'InstallError'
}

/** What install needs from the system: commands and files, replaceable in tests. */
export interface InstallSystem {
  /** Runs a command; resolves with its exit code and output, rejects only when it can't start. */
  run(command: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }>
  writable(path: string): Promise<boolean>
  exists(path: string): Promise<boolean>
  mkdir(path: string): Promise<void>
  mkdtemp(prefix: string): Promise<string>
  remove(path: string): Promise<void>
  list(path: string): Promise<string[]>
  /** Modification time, ms since 1970. */
  modified(path: string): Promise<number>
}

export const nodeInstallSystem: InstallSystem = {
  run: (command, args) =>
    new Promise((resolve, reject) => {
      const child = execFile(command, args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') return reject(error)
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr })
      })
      child.stdin?.end()
    }),
  writable: (path) => access(path, constants.W_OK).then(() => true, () => false),
  exists: (path) => access(path).then(() => true, () => false),
  mkdir: async (path) => void (await mkdir(path, { recursive: true })),
  mkdtemp: (prefix) => mkdtemp(prefix),
  // Not fs.rm: in Electron, fs sees app.asar as a folder, so it can't delete an app bundle (ENOTEMPTY).
  remove: async (path) => {
    const { code, stderr } = await nodeInstallSystem.run('/bin/rm', ['-rf', path])
    if (code !== 0) throw new Error(`couldn't delete ${path}: ${stderr.trim()}`)
  },
  list: (path) => readdir(path).catch(() => []),
  modified: async (path) => (await stat(path)).mtimeMs,
}

/** The .app bundle an executable belongs to (`…/HussHuss.app/Contents/MacOS/HussHuss` → `…/HussHuss.app`), or undefined. */
export function bundleOf(executable: string): string | undefined {
  const macos = dirname(executable)
  const contents = dirname(macos)
  const bundle = dirname(contents)
  return basename(macos) === 'MacOS' && basename(contents) === 'Contents' && bundle.endsWith('.app') ? bundle : undefined
}

const runInstallSh = 'Run install.sh again to update it (see the release page), or ask whoever installed HussHuss there.'

/**
 * Refuses an install location the updater can't replace: not a bundle, translocated by Gatekeeper, or a
 * folder or bundle you can't write to (like /Applications set up by another user). Resolves with its folder.
 */
export async function checkInstallable(target: string | undefined, system: InstallSystem = nodeInstallSystem): Promise<string> {
  if (!target) throw new InstallError("HussHuss isn't running from an app bundle, so it can't update itself.")
  // App Translocation runs a quarantined app from a read-only random path (PLATFORMS.md §3.1).
  if (target.includes('/AppTranslocation/')) throw new InstallError('HussHuss is running from a temporary read-only copy (App Translocation). Move it to Applications, open it from there, and update again.')
  const folder = dirname(target)
  // Moving a folder to a new parent needs write access to its parent and to the folder itself (its `..`).
  if (!(await system.writable(folder))) throw new InstallError(`You can't write to ${folder}, so HussHuss can't replace itself there. ${runInstallSh}`)
  if (!(await system.writable(target))) throw new InstallError(`You can't write to ${target} (another user's copy?), so HussHuss can't replace it. ${runInstallSh}`)
  return folder
}

/** The version in a bundle's Info.plist, or undefined. */
export async function bundleVersion(app: string, system: InstallSystem = nodeInstallSystem): Promise<string | undefined> {
  const { code, stdout } = await system.run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', join(app, 'Contents/Info.plist')])
  return code === 0 ? stdout.trim() : undefined
}

/**
 * Unpacks the verified zip beside `target`, checks the app inside (its signature, and that it's `version`),
 * and removes the quarantine attribute if it has one. Resolves with the staging folder and the staged app;
 * on failure the staging folder is gone.
 */
export async function stageUpdate(options: { zipPath: string; target: string; version: string; system?: InstallSystem }): Promise<{ stage: string; app: string; quarantined: boolean }> {
  const system = options.system ?? nodeInstallSystem
  const updates = join(dirname(options.target), UPDATE_FOLDER)
  await system.mkdir(updates)
  const stage = await system.mkdtemp(join(updates, 'stage-'))
  try {
    // ditto keeps the framework's symlinks and the signature's extended attributes, unlike most unzips.
    const unpacked = await system.run('/usr/bin/ditto', ['-x', '-k', options.zipPath, stage])
    if (unpacked.code !== 0) throw new InstallError(`couldn't unpack the update: ${unpacked.stderr.trim()}`)
    const app = join(stage, APP_BUNDLE)
    if (!(await system.exists(app))) throw new InstallError(`the update has no ${APP_BUNDLE} inside`)
    const signed = await system.run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app])
    if (signed.code !== 0) throw new InstallError(`the update's code signature is broken, so macOS would refuse it: ${signed.stderr.trim()}`)
    const version = await bundleVersion(app, system)
    if (version !== options.version) throw new InstallError(`the update says it is version ${version ?? '(none)'}, not ${options.version}`)
    // Node's fetch doesn't quarantine what it writes (PLATFORMS.md §3.2); strip the flag only if something added it.
    const quarantined = (await system.run('/usr/bin/xattr', ['-p', 'com.apple.quarantine', app])).code === 0
    if (quarantined) {
      const stripped = await system.run('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', app])
      if (stripped.code !== 0) throw new InstallError(`couldn't remove the quarantine attribute: ${stripped.stderr.trim()}`)
    }
    return { stage, app, quarantined }
  } catch (error) {
    await system.remove(stage).catch(() => undefined)
    throw error
  }
}

/**
 * The helper that swaps the bundles, run detached with /bin/sh once the app is about to quit. Arguments:
 * <app pid> <target> <staged app> <update folder> <stage folder> <open|none>. The same steps as install.sh:
 * move the old copy aside, move the new one in, put the old one back if that fails. Then it opens the new
 * app, and deletes the old copy unless helpers (agentd, runners, MCP shims) still run from it.
 */
export const SWAP_SCRIPT = `#!/bin/sh
set -u
pid=$1 target=$2 new=$3 updates=$4 stage=$5 relaunch=$6
log() { printf '%s HussHuss update: %s\\n' "$(/bin/date '+%Y-%m-%d %H:%M:%S')" "$*"; }
reopen() { if [ "$relaunch" = open ]; then /usr/bin/open "$target" || log "couldn't open $target"; fi; }
fail() { log "$*"; /bin/rm -rf "$stage"; reopen; exit 1; }

n=0
while /bin/kill -0 "$pid" 2>/dev/null; do
  n=$((n + 1))
  if [ "$n" -ge 600 ]; then log "HussHuss (pid $pid) didn't quit within a minute; the update is cancelled"; /bin/rm -rf "$stage"; exit 1; fi
  /bin/sleep 0.1
done

# Helpers from this copy (agentd, runners, MCP shims) were started as $target/Contents/MacOS/<executable> <script>;
# the window's own Electron helpers live in Contents/Frameworks and quit with it.
helpers=$(/bin/ps -axww -o args= | /usr/bin/awk -v p="$target/Contents/MacOS/" 'index($0, p) == 1 { n++ } END { print n + 0 }')

old="$updates/old-$(/bin/date +%s)"
/bin/mv "$target" "$old" || fail "couldn't move $target out of the way; nothing changed"
if ! /bin/mv "$new" "$target"; then
  /bin/mv "$old" "$target" || { log "couldn't put the old copy back: it is in $old"; exit 1; }
  fail "couldn't move the new app into $target; the old one is back in place"
fi
log "installed the update in $target"
# cleanOldCopies counts what started up to 2s after the swap as from the old copy (ps's etime has a one-second
# resolution), so while helpers keep the old copy the new window waits that out, or it would keep it too.
if [ "$helpers" -gt 0 ]; then /bin/sleep 3; fi
reopen
/bin/rm -rf "$stage"
if [ "$helpers" -eq 0 ]; then
  /bin/rm -rf "$old" && log "deleted the old copy"
else
  log "kept the old copy in $old: $helpers helper process(es) still run from it. HussHuss deletes it once they have stopped."
fi
`

/**
 * Starts the swap helper, detached, logging to `log`; the caller quits the app right after. `relaunch: false`
 * is for tests, which must not open anything.
 */
export async function launchSwap(options: { pid: number; target: string; app: string; stage: string; log: string; relaunch?: boolean }): Promise<void> {
  const script = join(options.stage, 'swap.sh')
  await writeFile(script, SWAP_SCRIPT, { mode: 0o700 })
  const out = openSync(options.log, 'a')
  const updates = join(dirname(options.target), UPDATE_FOLDER)
  spawn('/bin/sh', [script, String(options.pid), options.target, options.app, updates, options.stage, options.relaunch === false ? 'none' : 'open'], {
    detached: true,
    stdio: ['ignore', out, out],
  }).unref()
}

/** Seconds from ps's `etime` ([[dd-]hh:]mm:ss). */
export function parseElapsed(text: string): number | undefined {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(text.trim())
  if (!match) return undefined
  return Number(match[1] ?? 0) * 86400 + Number(match[2] ?? 0) * 3600 + Number(match[3]) * 60 + Number(match[4])
}

/** Processes started as `<target>/Contents/MacOS/…`, with their start time (seconds since 1970), from `ps -axww -o etime=,args=`. */
export function helpersOf(target: string, ps: string, nowSeconds: number): { started: number; args: string }[] {
  const prefix = `${target}/Contents/MacOS/`
  const found: { started: number; args: string }[] = []
  for (const line of ps.split('\n')) {
    const match = /^\s*(\S+)\s+(.*)$/.exec(line)
    if (!match || !match[2]!.startsWith(prefix)) continue
    const elapsed = parseElapsed(match[1]!)
    if (elapsed !== undefined) found.push({ started: nowSeconds - elapsed, args: match[2]! })
  }
  return found
}

/**
 * Deletes old copies (`old-<seconds>`) once no helper started before their swap still runs, and staging
 * folders left from an update that never finished (a day old). Resolves with the copies kept.
 * Helpers run under the bundle's original path, so a helper from the old copy is one started before the swap.
 */
export async function cleanOldCopies(target: string, system: InstallSystem = nodeInstallSystem, now: number = Date.now()): Promise<string[]> {
  const updates = join(dirname(target), UPDATE_FOLDER)
  const entries = await system.list(updates)
  if (entries.length === 0) return []
  const nowSeconds = Math.floor(now / 1000)
  const ps = await system.run('/bin/ps', ['-axww', '-o', 'etime=,args='])
  if (ps.code !== 0) return entries // without the process list, keep everything
  const helpers = helpersOf(target, ps.stdout, nowSeconds)
  const kept: string[] = []
  for (const entry of entries) {
    const path = join(updates, entry)
    const old = /^old-(\d+)$/.exec(entry)
    if (old) {
      // ps's etime has a one-second resolution: count anything up to 2s after the swap as from before it.
      if (helpers.some((h) => h.started <= Number(old[1]) + 2)) kept.push(path)
      else await system.remove(path)
    } else if (entry.startsWith('stage-') && now - (await system.modified(path).catch(() => now)) > 24 * 60 * 60 * 1000) {
      await system.remove(path)
    }
  }
  return kept
}
