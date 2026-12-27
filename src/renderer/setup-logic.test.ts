import { describe, expect, it } from 'vitest'
import type { DoctorCheck, DoctorReport } from '../preload/api'
import { lineActions, lineState, shouldShowSetup, summary, updateAction } from './setup-logic'

const check = (id: DoctorCheck['id'], status: DoctorCheck['status'], required = true, actions: DoctorCheck['actions'] = []): DoctorCheck => ({ id, title: id, status, message: '', required, actions })
const report = (ready: boolean, usable: DoctorReport['usable'], checks: DoctorCheck[] = []): DoctorReport => ({ ready, usable, checks, checkedAt: 0 })

describe('shouldShowSetup', () => {
  it('shows on first launch, even when everything is ready', () => {
    expect(shouldShowSetup(false, report(true, ['claude']))).toBe(true)
    expect(shouldShowSetup(false, undefined)).toBe(true)
  })
  it('stays hidden after the first time while a CLI is usable', () => {
    expect(shouldShowSetup(true, report(true, ['codex']))).toBe(false)
  })
  it('comes back whenever no CLI is usable', () => {
    expect(shouldShowSetup(true, report(false, []))).toBe(true)
  })
  it("doesn't come back just because the checks couldn't run", () => {
    expect(shouldShowSetup(true, undefined)).toBe(false)
  })
})

describe('agy lines', () => {
  it('keeps the key entry on a line that passes, so the key can be replaced', () => {
    const key: DoctorCheck['actions'] = [{ kind: 'geminiKey', id: 'gemini-key', label: 'Enter Gemini API key…', url: 'https://aistudio.google.com/apikey' }]
    expect(lineActions(check('agy-signin', 'missing', true, key))).toEqual(key)
    expect(lineActions(check('agy-signin', 'ok', true, key))).toEqual(key)
    expect(summary(report(true, ['claude', 'codex', 'agy']))).toBe('Ready. You can start chats with Claude Code, Codex, Antigravity.')
  })
})

describe('lines', () => {
  it('reads each status', () => {
    expect(lineState(check('git', 'ok'))).toBe('pass')
    expect(lineState(check('git', 'missing'))).toBe('fail')
    expect(lineState(check('codex', 'missing', false))).toBe('optional')
    expect(lineState(check('claude-signin', 'warning'))).toBe('warn')
  })
  it('offers installs only on lines that fail', () => {
    const actions: DoctorCheck['actions'] = [
      { kind: 'install', id: 'install', label: 'Install', command: 'x' },
      { kind: 'choosePath', id: 'choose-path', label: 'Choose path…', tool: 'codex' },
    ]
    expect(lineActions(check('codex', 'missing', true, actions)).map((a) => a.id)).toEqual(['install', 'choose-path'])
    expect(lineActions(check('codex', 'ok', true, actions)).map((a) => a.id)).toEqual(['choose-path'])
    const signIn: DoctorCheck['actions'] = [{ kind: 'signIn', id: 'sign-in', label: 'Sign in', command: 'codex login' }]
    expect(lineActions(check('codex-signin', 'ok', true, signIn))).toEqual(signIn)
  })
  it('keeps a CLI’s update on its passing line, where the status bar finds it', () => {
    const update: DoctorCheck['actions'][number] = { kind: 'update', id: 'update', label: 'Update to 0.180.0', command: 'brew upgrade --cask codex' }
    const line = check('codex', 'ok', true, [update, { kind: 'choosePath', id: 'choose-path', label: 'Choose path…', tool: 'codex' }])
    expect(lineActions(line).map((a) => a.id)).toEqual(['update', 'choose-path'])
    expect(updateAction(report(true, ['codex'], [line]), 'codex')).toEqual(update)
    expect(updateAction(report(true, ['codex'], [line]), 'claude')).toBeUndefined()
  })
})

describe('summary', () => {
  it('names the CLIs ready to use', () => {
    expect(summary(report(true, ['claude', 'codex']))).toBe('Ready. You can start chats with Claude Code and Codex.')
  })
  it('says what is missing', () => {
    expect(summary(report(false, []))).toBe('Install and sign in to Claude Code, Codex or Antigravity (one is enough).')
    expect(summary(report(false, ['claude'], [check('git', 'missing')]))).toBe('HussHuss needs git.')
    expect(summary(report(false, [], [check('tmux', 'missing'), check('git', 'missing')]))).toBe('HussHuss needs tmux and git, and install and sign in to Claude Code, Codex or Antigravity (one is enough).')
  })
})
