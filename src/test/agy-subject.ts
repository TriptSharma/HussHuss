import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgyAdapter, locateAgy } from '../core/agent/agy/adapter'
import { writeGeminiKey } from '../core/agent/agy/key'
import type { ContractSubject } from '../core/agent/contract.test'
import { locateTmux } from '../core/tmux/tmux'
import { realSubject } from './claude-subject'

/**
 * The Gemini API key for the real agy: GEMINI_API_KEY, or the one in the .env file HUSSHUSS_AGY_ENV names. Never
 * printed; it goes to a temp agy folder's key file, as the setup screen stores it.
 */
function geminiKey(): string | undefined {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY
  const file = process.env.HUSSHUSS_AGY_ENV
  if (!file) return undefined
  const line = readFileSync(file, 'utf8')
    .split('\n')
    .find((l) => l.startsWith('GEMINI_API_KEY='))
  return line?.slice('GEMINI_API_KEY='.length).trim().replace(/^["']|["']$/g, '') || undefined
}

/**
 * Real agy in tmux, only with HUSSHUSS_REAL_AGENTS=1 and a key. The free tier's working model by default
 * (HUSSHUSS_AGY_MODEL picks another): it allows few requests a minute and a day, and a 429 comes as agent text.
 */
export const agyAvailable = process.env.HUSSHUSS_REAL_AGENTS === '1' && !!locateAgy() && !!locateTmux() && !!geminiKey()

export function agySubject(): ContractSubject {
  const home = mkdtempSync(join(tmpdir(), 'husshuss-agy-'))
  writeGeminiKey(home, geminiKey()!)
  return realSubject('Antigravity', (runner) => new AgyAdapter({ ...runner, home, model: process.env.HUSSHUSS_AGY_MODEL ?? 'gemini-4-hydrogen-low' }), {
    turnTimeoutMs: 180_000,
    reply: (word) => `Reply with exactly the word ${word} and nothing else.`,
    writeNote: 'Use write_file to create note.txt in the current folder containing exactly: hi. Then reply DONE.',
    // No app MCP server here, so the writer has agy's own run_command, which asks.
    needsPermission: 'Use run_command to run exactly this shell command: date > perm.txt. If it is refused, reply REFUSED and do nothing else.',
    asksQuestion: '', // no built-in questions: ask_question is left out of the custom agents
    proposesPlan: '', // no plan approval
    slowReply: 'Write the numbers from 1 to 300, one per line, each followed by a short word. Do not use any tools.',
    remember: (word) => `Remember the codeword ${word}. Reply with just OK.`,
    recall: 'List every codeword I have given you, comma-separated, and nothing else.',
  })
}
