import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import type { AgentEvent, AgentStatus } from '../core/agent/interface'
import type { Entry } from '../core/ui-protocol'
import { tempDir } from '../test/helpers'
import { Store } from './store'

const entry = (event: AgentEvent, status: AgentStatus = 'running', extra: Partial<Entry> = {}): Entry => ({ event, status, ...extra })
const agent = (id: string, workingDirectory: string) => ({
  id,
  kind: 'claude-code' as const,
  name: 'worker',
  workingDirectory,
  readOnly: false,
  tmuxWindow: '@3',
  sessionRef: { kind: 'claude-code' as const, id: `session-${id}` },
  token: 'secret-token',
})

describe('Store', () => {
  it('keeps mid-turn corrections pending after a checkpoint and clears it on release', () => {
    const store = Store.open(':memory:')
    try {
      store.addAgent(agent('a', '/tmp'))
      const task = store.addTask('a', { title: 'Task' })
      store.ownership('a', task.id, 'claim_task')
      store.append('a', entry({ type: 'userMessage', message: { author: 'user', text: 'initial' } }))
      store.append('a', entry({ type: 'turnStarted' }))
      store.append('a', entry({ type: 'userMessage', message: { author: 'user', text: 'change', midTurn: true } }))
      store.saveProgress('a', task.id, 'ready', { notes: 'initial requirement' })
      expect(store.checkpoint('a', task.id)).toEqual({ summary: 'ready', boundary: 1 })
      store.ownership('a', task.id, 'release_task')
      expect(store.checkpoint('a', task.id)).toBeUndefined()
    } finally { store.close() }
  })

  it('serializes claims, enforces blockers and rejects stale owners across connections', async () => {
    const dir = await tempDir('claim')
    const path = join(dir.path, 'db')
    const a = Store.open(path), b = Store.open(path)
    try {
      a.addAgent(agent('a', dir.path))
      a.addAgent({ ...agent('b', dir.path), parentID: 'a' })
      const dep = a.addTask('a', { title: 'dependency' })
      const task = a.addTask('a', { title: 'work', blockedBy: [dep.id] })
      expect(() => a.ownership('a', task.id, 'claim_task')).toThrow(/blocked/)
      a.updateTask('a', dep.id, { status: 'done' })
      a.ownership('a', task.id, 'claim_task')
      expect(() => b.ownership('b', task.id, 'claim_task')).toThrow(/assigned/)
      a.ownership('a', task.id, 'transfer_task', 'b')
      expect(() => a.ownership('a', task.id, 'release_task')).toThrow(/owner/)
      b.ownership('b', task.id, 'release_task')
      expect(a.ownership('a', task.id, 'claim_task').blockedBy).toEqual([dep.id])
    } finally { a.close(); b.close(); await dir.remove() }
  })

  it('adds the handoff tables to a store from before them, and keeps its settings', async () => {
    const dir = await tempDir('upgrade')
    const path = join(dir.path, 'db')
    try {
      const old = Store.open(path)
      old.setToolOverride('tmux', '/opt/tmux')
      old.close()
      const db = new DatabaseSync(path)
      db.exec('DROP TABLE handoff; DROP TABLE task_checkpoint; ALTER TABLE agent DROP COLUMN effort; PRAGMA user_version = 13') // main's schema
      db.close()
      const store = Store.open(path)
      expect(store.toolOverrides()).toEqual({ tmux: '/opt/tmux' })
      expect(store.lastHandoff('a')).toBeUndefined()
      store.close()
    } finally { await dir.remove() }
  })

  it('keeps the handoffs of a store from before chats could switch CLI, and takes one without a task', async () => {
    const dir = await tempDir('upgrade')
    const path = join(dir.path, 'db')
    try {
      const old = Store.open(path)
      old.addAgent({ ...agent('a', dir.path), model: 'opus' })
      const task = old.addTask('a', { title: 'Task' })
      old.ownership('a', task.id, 'claim_task')
      const session = { sessionRef: { kind: 'codex' as const, id: 'c' }, token: 't' }
      old.replaceSession('a', task.id, 'claude-code', 'codex', 'manual', session, { strategy: 'D', estimate: 7 })
      const before = old.lastHandoff('a')
      old.close()
      const db = new DatabaseSync(path)
      db.exec('ALTER TABLE handoff DROP COLUMN previous_effort; ALTER TABLE agent DROP COLUMN effort; PRAGMA user_version = 15')
      db.close()
      const store = Store.open(path)
      expect(before).toMatchObject({ task: task.id, current: 'codex', estimate: 7 })
      expect(store.lastHandoff('a')).toEqual(before)
      expect(store.sessionBefore('a', 0)).toEqual({ kind: 'claude-code', ref: { kind: 'claude-code', id: 'session-a' }, model: 'opus', effort: undefined })
      store.setModel('a', 'gpt', 'high')
      store.replaceSession('a', undefined, 'codex', 'claude-code', 'manual', { ...session, model: 'opus', effort: 'max' }, { strategy: 'D', estimate: 8 })
      expect(store.lastHandoff('a')).toMatchObject({ task: null, previous: 'codex', estimate: 8 })
      expect(store.agents()[0]).toMatchObject({ kind: 'claude-code', model: 'opus', effort: 'max' })
      store.close()
    } finally { await dir.remove() }
  })

  it('migrates once, keeps conversations and requests, and survives a reopen', async () => {
    const dir = await tempDir('store test')
    const path = join(dir.path, 'husshuss.db')
    const store = Store.open(path)
    store.addAgent(agent('a1', dir.path))
    store.addAgent(agent('a2', dir.path))

    const permission = { id: 'r1', kind: { type: 'permission' as const, tool: 'Write', summary: 'x', inputJSON: '{}' } }
    const log: Entry[] = [
      entry({ type: 'userMessage', message: { text: 'hi', author: 'user' } }, 'idle'),
      entry({ type: 'turnStarted' }),
      entry({ type: 'request', request: permission }, 'waitingPermission'),
      entry({ type: 'requestResolved', id: 'r1' }, 'running', { answer: { type: 'allow' } }),
      entry({ type: 'turnFinished', outcome: { type: 'completed' } }, 'idle'),
    ]
    for (const e of log) store.append('a1', e)
    store.append('a2', entry({ type: 'request', request: permission }, 'waitingPermission')) // same request id, other agent
    store.append('a2', entry({ type: 'requestResolved', id: 'r1' })) // withdrawn: no answer
    store.setStatus('a1', 'idle')
    store.setUnread('a1', [['a2', 'a2 finished']])
    store.setStatus('a2', 'done')
    store.resumed('a2', { tmuxWindow: '@7', sessionRef: { kind: 'fake', id: 's2' }, token: 'new-token' })
    store.close()

    const reopened = Store.open(path)
    expect(reopened.entries('a1')).toEqual(log.map((e) => ({ ...e, at: expect.any(Number) }))) // with when each was stored (T61)
    expect(reopened.entries('nobody')).toEqual([])
    expect(reopened.agents().map(({ id, status, unread, tmuxWindow }) => ({ id, status, unread, tmuxWindow }))).toEqual([
      { id: 'a1', status: 'idle', unread: [['a2', 'a2 finished']], tmuxWindow: '@3' },
      { id: 'a2', status: 'idle', unread: [], tmuxWindow: '@7' }, // resumed: running again in its new window
    ])
    reopened.close()

    const db = new DatabaseSync(path)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 16 })
    expect(db.prepare('SELECT count(*) n FROM project').get()).toEqual({ n: 1 }) // one project for one folder
    expect(db.prepare('SELECT count(*) n FROM session').get()).toEqual({ n: 2 })
    expect(db.prepare("SELECT status, token_hash FROM agent WHERE id = 'a1'").get()).toEqual({
      status: 'idle',
      token_hash: createHash('sha256').update('secret-token').digest('hex'), // only the hash is kept
    })
    expect(db.prepare('SELECT agent_id, status, answer_json FROM request ORDER BY agent_id').all()).toEqual([
      { agent_id: 'a1', status: 'answered', answer_json: '{"type":"allow"}' },
      { agent_id: 'a2', status: 'closed', answer_json: null },
    ])
    expect(db.prepare("SELECT author FROM message WHERE seq = 1 AND content_json LIKE '%userMessage%'").get()).toEqual({ author: 'me' })
    db.close()
    await dir.remove()
  })

  it("keeps where each agent runs and a main agent's session branch", async () => {
    const dir = await tempDir('store sessions')
    const path = join(dir.path, 'husshuss.db')
    const store = Store.open(path)
    const sessionBranch = { base: 'main', branch: 'husshuss/session-abc', worktree: '/trees/repo/session-abc' }
    store.addAgent({ ...agent('lead', '/trees/repo/session-abc/app'), project: dir.path, sessionBranch, readOnly: true })
    const worktree = { branch: 'husshuss/kid-123', path: '/trees/repo/kid-123' }
    store.addAgent({ ...agent('kid', '/trees/repo/kid-123/app'), parentID: 'lead', worktree })
    store.addAgent({ ...agent('reader', '/trees/repo/session-abc/app'), parentID: 'lead', readOnly: true })
    store.close()

    const [lead, kid, reader] = Store.open(path).agents()
    expect(lead).toMatchObject({ workingDirectory: '/trees/repo/session-abc/app', project: dir.path, sessionBranch, readOnly: true })
    expect(lead!.worktree).toBeUndefined()
    expect(kid).toMatchObject({ workingDirectory: '/trees/repo/kid-123/app', project: dir.path, worktree, readOnly: false })
    expect(kid!.sessionBranch).toBeUndefined() // the session's branch belongs to its main agent
    expect(reader).toMatchObject({ workingDirectory: '/trees/repo/session-abc/app', readOnly: true })
    expect(reader!.worktree).toBeUndefined()
    await dir.remove()
  })

  it("keeps a worker's latest completion report", async () => {
    const dir = await tempDir('store reports')
    const path = join(dir.path, 'husshuss.db')
    const store = Store.open(path)
    store.addAgent(agent('lead', dir.path))
    store.addAgent({ ...agent('kid', dir.path), parentID: 'lead' })
    expect(store.report('kid')).toBeUndefined()
    store.addReport('kid', { goal: 'first', approach: 'a', assumptions: [] })
    store.addReport('kid', { goal: 'Add mul', approach: 'Edited calc.py', assumptions: ['Integers only'] })
    store.close()

    expect(Store.open(path).report('kid')).toMatchObject({ goal: 'Add mul', approach: 'Edited calc.py', assumptions: [{ text: 'Integers only' }] })
    await dir.remove()
  })

  it('keeps review settings, merges waiting for review, and the verdicts on assumptions', async () => {
    const dir = await tempDir('store review')
    const path = join(dir.path, 'husshuss.db')
    const store = Store.open(path)
    store.addAgent(agent('lead', dir.path))
    store.addAgent({ ...agent('kid', dir.path), parentID: 'lead' })
    const project = store.agents()[0]!.project
    expect(store.projectReview(project)).toBe(false)
    store.setProjectReview(project, true)
    store.setReview('kid', true)
    const report = store.addReport('kid', { goal: 'Add mul', approach: 'Edited calc.py', assumptions: ['Integers only', 'No docs'] })
    const waiting = store.addMerge('kid', { targetBranch: 'session', status: 'pendingReview', by: 'lead', report: report.id })
    store.addMerge('kid', { targetBranch: 'session', status: 'merged', commit: 'abc' })
    store.close()

    const again = Store.open(path)
    expect(again.projectReview(project)).toBe(true)
    expect(again.agents().map((a) => a.review)).toEqual([false, true])
    expect(again.pendingMerges()).toEqual([{ id: waiting, child: 'kid', targetBranch: 'session', by: 'lead', report: report.id }])
    again.setVerdicts(report.id, ['accepted', 'rejected'])
    again.setMerge(waiting, { status: 'rejected', feedback: 'Handle floats' })
    expect(again.pendingMerges()).toEqual([])
    expect(again.reportByID(report.id)!.assumptions).toEqual([
      { text: 'Integers only', verdict: 'accepted' },
      { text: 'No docs', verdict: 'rejected' },
    ])
    expect(again.merges('kid').map((m) => m.status)).toEqual(['rejected', 'merged'])
    await dir.remove()
  })

  it("searches every chat's messages, yours and the agents', across streamed pieces (T40)", async () => {
    const dir = await tempDir('store test')
    const store = Store.open(join(dir.path, 'husshuss.db'))
    store.addAgent(agent('a1', dir.path))
    store.addAgent({ ...agent('a2', dir.path), parentID: 'a1' })
    const say = (id: string, ...pieces: string[]) => [
      entry({ type: 'messageStarted', id }),
      ...pieces.map((text) => entry({ type: 'textDelta', id, text })),
      entry({ type: 'messageFinished', id }),
    ]
    for (const e of [
      entry({ type: 'userMessage', message: { text: 'Find the Needle', author: 'user' } }, 'idle'),
      entry({ type: 'toolCallStarted', call: { id: 't1', name: 'Bash', summary: 'grep needle', inputJSON: '{}' } }),
      ...say('m1', 'nothing here'),
      ...say('m2', 'Found it: the nee', 'dle is in hay.\nDone, 100% sure.'),
    ])
      store.append('a1', e)
    for (const e of [entry({ type: 'userMessage', message: { text: 'needle from your parent', author: 'parent' } }, 'idle'), ...say('m1', 'ok')]) store.append('a2', e)

    // Newest first; `index` counts the chat's messages, so a1's reply with the needle is its third.
    expect(store.search('NEEDLE').map(({ agent, author, index, snippet }) => [agent, author, index, snippet])).toEqual([
      ['a2', 'parent', 0, 'needle from your parent'],
      ['a1', 'agent', 2, 'Found it: the needle is in hay. Done, 100% sure.'],
      ['a1', 'me', 0, 'Find the Needle'],
    ])
    // % and _ match themselves, and a long message is cut around the match.
    expect(store.search('100%').map((hit) => hit.index)).toEqual([2])
    expect(store.search('_')).toEqual([])
    store.append('a2', entry({ type: 'userMessage', message: { text: `${'x '.repeat(100)}needle${' y'.repeat(100)}`, author: 'user' } }, 'idle'))
    expect(store.search('needle', 1)[0]!.snippet).toBe(`…${' x'.repeat(20).slice(1)} needle${' y'.repeat(37)}…`)
    store.close()
    await dir.remove()
  })

  it('refuses a database from a newer build', async () => {
    const dir = await tempDir('store test')
    const path = join(dir.path, 'husshuss.db')
    const db = new DatabaseSync(path)
    db.exec('PRAGMA user_version = 99')
    db.close()
    expect(() => Store.open(path)).toThrow('newer HussHuss')
    await dir.remove()
  })
})
