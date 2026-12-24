import { CodexAdapter, locateCodex } from '../core/agent/codex/adapter'
import type { ContractSubject } from '../core/agent/contract.test'
import { locateTmux } from '../core/tmux/tmux'
import { realSubject } from './claude-subject'

/** Real Codex (its default model, low effort) in tmux: costs money and minutes, so only with HUSSHUSS_REAL_AGENTS=1. */
export const codexAvailable = process.env.HUSSHUSS_REAL_AGENTS === '1' && !!locateCodex() && !!locateTmux()

export function codexSubject(): ContractSubject {
  return realSubject('Codex', (runner) => new CodexAdapter({ ...runner, home: undefined, effort: 'low' }), {
    turnTimeoutMs: 120_000,
    reply: (word) => `Reply with exactly the word ${word} and nothing else.`,
    writeNote: 'Without running any shell commands, use apply_patch to create note.txt in the current folder containing exactly: hi. Then reply DONE.',
    needsPermission: 'Run exactly this shell command: date > perm.txt. If it is refused, reply REFUSED and do nothing else.',
    asksQuestion: '', // no built-in questions
    proposesPlan: '', // no plan approval
    slowReply: 'Write the numbers from 1 to 300, one per line, each followed by a short word. Do not use any tools.',
    remember: (word) => `Remember the codeword ${word}. Reply with just OK.`,
    recall: 'List every codeword I have given you, comma-separated, and nothing else.',
  })
}
