import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// The Gemini API key HussHuss's agy agents sign in with (G4). Google doesn't allow a personal login (`agy login`) to
// drive an orchestrator, so agents use a key. It lives in the app's own agy folder; the adapter passes it to agy in
// GEMINI_API_KEY only, never in argv, and nothing here logs it.

export const GEMINI_KEY_FILE = 'gemini-api-key'

/**
 * The agent-runner reads the key from this folder into agy's environment (G3). The key itself can't travel in
 * the tmux window's environment: tmux gets that as `-e` arguments, and command lines are visible to every user.
 */
export const GEMINI_KEY_HOME_ENV = 'HUSSHUSS_GEMINI_KEY_HOME'

const fileOf = (home: string) => join(home, GEMINI_KEY_FILE)

/** The stored key, trimmed; undefined when there's none (or it's blank). */
export function readGeminiKey(home: string): string | undefined {
  try {
    return readFileSync(fileOf(home), 'utf8').trim() || undefined
  } catch {
    return undefined
  }
}

/** Stores the key, readable by you only. Written to a temp file first, so a crash never leaves half a key. */
export function writeGeminiKey(home: string, key: string): void {
  const value = key.trim()
  if (!value) throw new Error('The Gemini API key is empty.')
  if (/\s/.test(value)) throw new Error("A Gemini API key has no spaces or line breaks. Paste just the key.")
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const temp = `${fileOf(home)}.${process.pid}.tmp`
  writeFileSync(temp, `${value}\n`, { mode: 0o600 })
  chmodSync(temp, 0o600) // the mode above is masked by umask, and ignored for an existing file
  renameSync(temp, fileOf(home))
}

export function hasGeminiKey(home: string): boolean {
  return existsSync(fileOf(home)) && readGeminiKey(home) !== undefined
}
