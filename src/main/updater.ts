import { readFileSync, writeFileSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { BrowserWindow, app, dialog, ipcMain, shell } from 'electron'
import { CLI_LABEL } from '../core/doctor'
import { supportDir } from '../core/paths'
import { CHECK_INTERVAL_MS, UPDATE_PUBLIC_KEY, UPDATE_REPO, updatesEnabled } from '../core/update/config'
import { downloadRelease } from '../core/update/download'
import { bundleOf, checkInstallable, cleanOldCopies, launchSwap, stageUpdate } from '../core/update/install'
import { type Release, fetchReleases, newestRelease, releasesUrl } from '../core/update/release'
import { isNewer } from '../core/update/version'
import type { CliUpdate, UpdateAction, UpdateState, UpdateStatus } from '../preload/api'
import { cliUpdates, onAgentdWaiting, onToolsRescanned } from './agents'

// The in-app updater (I5, docs/PLATFORMS.md §3.4). Squirrel.Mac needs a Developer ID signature, which
// HussHuss doesn't have, so: look at GitHub Releases at start, every 12 hours and from the menu; show an
// update in the status bar; on Install, download with Node's fetch, verify (src/core/update/verify.ts),
// unpack beside the app, and let a detached helper swap the bundles after the app quits. The same checks ask agentd
// which agent CLIs have a newer version (src/core/update/cli.ts); the setup screen runs their update commands.

/** For testing against a local release: a URL that answers like GitHub's release list. */
const apiUrl = () => process.env.HUSSHUSS_UPDATE_API_URL || releasesUrl(UPDATE_REPO)
// Only a packaged app checks: a development build would offer to replace itself with a release.
const enabled = () => (app.isPackaged && updatesEnabled()) || Boolean(process.env.HUSSHUSS_UPDATE_API_URL)
/** The release files for this machine; only macOS on Apple Silicon has them so far. */
const platform = process.platform === 'darwin' && process.arch === 'arm64' ? 'mac-arm64' : undefined

const settingsPath = () => join(app.getPath('userData'), 'updates.json')
export function readUpdateSettings(): { allowPrerelease: boolean } {
  try {
    return { allowPrerelease: (JSON.parse(readFileSync(settingsPath(), 'utf8')) as { allowPrerelease?: unknown }).allowPrerelease === true }
  } catch {
    return { allowPrerelease: false }
  }
}
export function setAllowPrerelease(allow: boolean): void {
  writeFileSync(settingsPath(), JSON.stringify({ ...readUpdateSettings(), allowPrerelease: allow }) + '\n')
}

let state: UpdateState = { status: { state: 'idle' } }
let release: Release | undefined
let busy = false

function publish(status?: UpdateStatus, finishing?: number | null): void {
  state = { ...state, status: status ?? state.status, finishing: finishing === null ? undefined : (finishing ?? state.finishing) }
  for (const window of BrowserWindow.getAllWindows()) window.webContents.send('update:state', state)
}

const message = (text: string, detail?: string, type: 'info' | 'warning' = 'info') => {
  const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const options = { type, message: text, detail, buttons: ['OK'] }
  return window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options)
}

/**
 * Asks agentd which agent CLIs have a newer version (`check`: looked up online first) and shows them in the status bar.
 * Quiet when it fails: agentd may still be starting. Resolves with the updates shown.
 */
async function checkCliUpdates(check: boolean): Promise<CliUpdate[]> {
  try {
    const cli = await cliUpdates(check)
    state = { ...state, cli: cli.length ? cli : undefined }
    publish()
  } catch (error) {
    console.warn('cli update check:', error)
  }
  return state.cli ?? []
}

/** A dialog's line about the CLI updates, if any. */
const cliNote = (cli: CliUpdate[]) => (cli.length ? `\n\nUpdates for ${cli.map((u) => `${CLI_LABEL[u.cli]} (${u.current} → ${u.latest})`).join(', ')} are in the status bar.` : '')

/** Looks for a newer release, and for CLI updates. `manual` (from the menu) says what it found in a dialog; otherwise only an update shows, in the status bar. */
export async function checkForUpdates(manual: boolean): Promise<void> {
  const cli = checkCliUpdates(true)
  if (!enabled() || !platform) {
    const why = !platform ? 'There are no HussHuss releases for this kind of Mac yet.' : app.isPackaged ? 'It was built without a release repository (HUSSHUSS_REPO, docs/RELEASING.md).' : 'Only the packaged app updates itself; a development build updates with git pull.'
    if (manual) await message('Updates are off in this build.', why + cliNote(await cli))
    return
  }
  if (busy) return
  try {
    const found = newestRelease(await fetchReleases(apiUrl()), UPDATE_REPO, platform, readUpdateSettings().allowPrerelease)
    const current = app.getVersion()
    if (found && isNewer(found.version, current)) {
      release = found
      publish({ state: 'available', current, version: found.version, notesUrl: found.notesUrl })
      if (manual) await message(`HussHuss ${found.version} is available.`, `You have ${current}. Install it from the status bar.${cliNote(await cli)}`)
    } else {
      if (state.status.state === 'available') publish({ state: 'idle' })
      if (manual) await message("You're up to date.", `HussHuss ${current} is the latest version.${cliNote(await cli)}`)
    }
  } catch (error) {
    console.warn('update check:', error)
    if (manual) await message("Couldn't check for updates.", String(error instanceof Error ? error.message : error), 'warning')
  }
}

async function install(): Promise<void> {
  const chosen = release
  if (!chosen || busy || !platform) return
  busy = true
  try {
    if (!app.isPackaged) throw new Error('Only the packaged app can update itself.')
    const target = bundleOf(app.getPath('exe'))
    // Before downloading: say at once when HussHuss can't replace itself where it is.
    await checkInstallable(target)
    publish({ state: 'downloading', version: chosen.version })
    const folder = join(supportDir(), 'updates', chosen.version)
    let shown = -1
    const zip = await downloadRelease(chosen, folder, {
      publicKey: UPDATE_PUBLIC_KEY,
      progress(done, total) {
        const percent = total ? Math.floor((done / total) * 100) : undefined
        if (percent !== undefined && percent !== shown) publish({ state: 'downloading', version: chosen.version, percent: (shown = percent) })
      },
    })
    publish({ state: 'installing', version: chosen.version })
    const staged = await stageUpdate({ zipPath: zip, target: target!, version: chosen.version })
    await rm(folder, { recursive: true, force: true })
    await mkdir(supportDir(), { recursive: true })
    await launchSwap({ pid: process.pid, target: target!, app: staged.app, stage: staged.stage, log: join(supportDir(), 'update.log') })
    // The helper waits for this process to exit, swaps the bundles and opens the new one. Agents keep running.
    app.quit()
  } catch (error) {
    console.warn('update:', error)
    publish({ state: 'failed', message: error instanceof Error ? error.message : String(error), version: chosen.version, notesUrl: chosen.notesUrl })
  } finally {
    busy = false
  }
}

/** Deletes copies an update replaced once no helper runs from them any more (src/core/update/install.ts). */
const cleanUp = () => {
  const target = app.isPackaged ? bundleOf(app.getPath('exe')) : undefined
  if (target) void cleanOldCopies(target).catch((error: unknown) => console.warn('update cleanup:', error))
}

export function serveUpdates(): void {
  ipcMain.on('update:subscribe', ({ sender }) => sender.send('update:state', state))
  ipcMain.handle('update:action', async (_event, action: UpdateAction) => {
    if (action === 'install') return install()
    if (action === 'check') return checkForUpdates(true)
    if (action === 'dismiss') return void publish(release ? { state: 'available', current: app.getVersion(), version: release.version, notesUrl: release.notesUrl } : { state: 'idle' })
    if (action === 'notes') {
      const url = state.status.state === 'available' || state.status.state === 'failed' ? state.status.notesUrl : undefined
      if (url && /^https?:\/\//.test(url)) await shell.openExternal(url)
    }
  })
  onAgentdWaiting((running) => publish(undefined, running ?? null))
  // After Check again on the setup screen (an update may have run there): compare with the versions found now.
  onToolsRescanned(() => void checkCliUpdates(false))
  // A little after start, so it doesn't compete with agentd starting; then every 12 hours.
  setTimeout(() => void checkForUpdates(false), 15_000).unref()
  setInterval(() => void checkForUpdates(false), CHECK_INTERVAL_MS).unref()
  setTimeout(cleanUp, 60_000).unref()
  setInterval(cleanUp, 10 * 60_000).unref()
}
