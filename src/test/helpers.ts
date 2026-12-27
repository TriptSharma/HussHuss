import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Polls `condition` until it holds, or fails after `timeoutMs`. */
export async function waitUntil(what: string, condition: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`timed out waiting for ${what}`)
}

/** A fresh temp folder with a space in its name, like the app's "Application Support" paths. */
export async function tempDir(prefix: string): Promise<{ path: string; remove: () => Promise<void> }> {
  const path = await mkdtemp(join(tmpdir(), `${prefix} `))
  return { path, remove: () => rm(path, { recursive: true, force: true }) } // the test's own temp folder
}

/** A new tmux server's socket for a test: a name in tmux's own folder, or a path when an agent runs the tests, whose sandbox closes that folder. */
export const testSocket = (name = ''): string => join(process.env.TMUX_TMPDIR ?? '', `husshuss-test-${name}${randomUUID().slice(0, 8)}`)

/** Whether commands can get their sandbox here. macOS has none inside another, so tests that start one are skipped when an agent runs them, never on CI. */
export const canSandbox = process.platform === 'darwin' && (!!process.env.CI || spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0)
