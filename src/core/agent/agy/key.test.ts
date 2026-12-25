import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GEMINI_KEY_FILE, hasGeminiKey, readGeminiKey, writeGeminiKey } from './key'

describe('Gemini key storage', () => {
  let dir: string
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'agy-key-'))))
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('has no key before one is written', () => {
    expect(readGeminiKey(dir)).toBeUndefined()
    expect(hasGeminiKey(dir)).toBe(false)
    expect(hasGeminiKey(join(dir, 'missing'))).toBe(false)
  })

  it('writes the trimmed key with mode 0600 and reads it back', () => {
    writeGeminiKey(dir, '  fake-key-123\n')
    expect(readGeminiKey(dir)).toBe('fake-key-123')
    expect(hasGeminiKey(dir)).toBe(true)
    expect(statSync(join(dir, GEMINI_KEY_FILE)).mode & 0o777).toBe(0o600)
  })

  it('creates the folder, and replaces a key (and a loose file mode) without leaving temp files', () => {
    const home = join(dir, 'agy')
    writeGeminiKey(home, 'one')
    writeFileSync(join(home, GEMINI_KEY_FILE), 'loose', { mode: 0o644 })
    writeGeminiKey(home, 'two')
    expect(readGeminiKey(home)).toBe('two')
    expect(statSync(join(home, GEMINI_KEY_FILE)).mode & 0o777).toBe(0o600)
    expect(readdirSync(home)).toEqual([GEMINI_KEY_FILE])
  })

  it('refuses an empty key or one with whitespace inside', () => {
    expect(() => writeGeminiKey(dir, '  ')).toThrow(/empty/)
    expect(() => writeGeminiKey(dir, 'a b')).toThrow(/no spaces/)
    expect(hasGeminiKey(dir)).toBe(false)
  })

  it('treats a blank file as no key', () => {
    writeFileSync(join(dir, GEMINI_KEY_FILE), '\n')
    expect(hasGeminiKey(dir)).toBe(false)
  })
})
