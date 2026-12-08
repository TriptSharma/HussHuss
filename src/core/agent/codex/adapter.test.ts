import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { adoptThread } from './adapter'

describe('adoptThread (T46)', () => {
  const thread = '01a25732-fc87-7f20-8374-1e1251ef6501'
  const file = `2026/12/08/rollout-2026-12-08T11-48-08-${thread}.jsonl`

  it("copies a chat from your Codex folder to the same place in the app's, once", () => {
    const root = mkdtempSync(join(tmpdir(), 'husshuss-adopt-'))
    const [yours, home] = [join(root, 'yours'), join(root, 'home')]
    mkdirSync(join(yours, 'sessions/2026/12/08'), { recursive: true })
    writeFileSync(join(yours, 'sessions', file), 'first')

    adoptThread(thread, home, yours)
    expect(readFileSync(join(home, 'sessions', file), 'utf8')).toBe('first')

    // The app's copy goes on alone from here: a later resume doesn't overwrite it.
    writeFileSync(join(yours, 'sessions', file), 'yours changed')
    adoptThread(thread, home, yours)
    expect(readFileSync(join(home, 'sessions', file), 'utf8')).toBe('first')
  })

  it('leaves an unknown chat, or a missing folder of yours, for Codex to report', () => {
    const root = mkdtempSync(join(tmpdir(), 'husshuss-adopt-'))
    adoptThread(thread, join(root, 'home'), join(root, 'nowhere'))
    mkdirSync(join(root, 'yours/sessions'), { recursive: true })
    adoptThread('another-thread', join(root, 'home'), join(root, 'yours'))
    expect(existsSync(join(root, 'home/sessions'))).toBe(false)
  })
})
