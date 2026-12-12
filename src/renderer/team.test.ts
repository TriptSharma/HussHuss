import { describe, expect, it } from 'vitest'
import type { TeamMessage } from '../preload/api'
import { filters, foldAnswers, lastWord, matches, tag, teamText } from './team'

const m = (from: string, to: string, kind: TeamMessage['kind'], text = ''): TeamMessage => ({ at: 0, from, to, kind, text })
const log = [m('you', 'lead', 'you', 'go'), m('lead', 'mul', 'task', 'mul it'), m('mul', 'lead', 'result', 'done'), m('husshuss', 'lead', 'note', 'merged'), m('sub', 'you', 'asks'), m('lead', 'sub', 'task', 'sub it')]

describe('team drawer', () => {
  it('filters by you, each pair that talked, and HussHuss', () => {
    expect(filters(log)).toEqual([
      { id: 'all', count: 6 },
      { id: 'you', count: 2 },
      { id: 'lead|mul', count: 2 },
      { id: 'lead|sub', count: 1 },
      { id: 'husshuss', count: 1 },
    ])
    expect(log.filter((x) => matches('lead|mul', x)).map((x) => x.text)).toEqual(['mul it', 'done'])
  })
  it('gives a card its latest message, leaving requests to the card', () => {
    expect(lastWord(log, 'mul')).toEqual({ dir: 'to', other: 'lead', text: 'done' })
    expect(lastWord(log, 'sub')).toEqual({ dir: 'from', other: 'lead', text: 'sub it' })
  })
  it('calls your first message to the main agent its task, and one to a sub-agent direct', () => {
    expect(tag(log[0]!, 'lead', true).word).toBe('your task')
    expect(tag(m('you', 'sub', 'you'), 'lead', false).word).toBe('direct')
    expect(tag(log[3]!, 'lead', false)).toEqual({ word: 'app note', tone: 'note' })
  })
})

describe('foldAnswers', () => {
  it('puts your answer on its request’s row', () => {
    const request = { type: 'permission' as const, tool: 'Bash', summary: 'ls', inputJSON: '{}' }
    const rows = foldAnswers([{ ...m('sub', 'you', 'asks'), request }, m('lead', 'sub', 'message', 'hi'), { ...m('you', 'sub', 'answer'), request, answer: { type: 'allow' } }])
    expect(rows.map((r) => [r.kind, teamText(r)])).toEqual([
      ['asks', 'Permission for Bash ls — Allowed'],
      ['message', 'hi'],
    ])
    expect(tag(rows[0]!, 'lead', false).word).toBe('you answered')
  })
})
