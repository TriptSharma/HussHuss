// exp.mjs <ui.sock> <db> <kind> <a|b> <folder>: one T47 run; prints one JSON line with its measurements.
import { connect } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
const [sock, dbPath, kind, option, folder] = process.argv.slice(2)
const s = connect(sock)
let n = 0, buf = '', agents = []
const pending = new Map()
const call = (b) => new Promise((r, j) => { pending.set(++n, (p) => (p.error ? j(new Error(p.error.message)) : r(p.result))); s.write(JSON.stringify({ ...b, id: n }) + '\n') })
s.on('data', (d) => {
  buf += d; const lines = buf.split('\n'); buf = lines.pop()
  for (const l of lines) { const p = JSON.parse(l); if (p.type === 'reply') pending.get(p.id)?.(p); if (p.type === 'agents') agents = p.agents }
})
await new Promise((r) => s.once('connect', r))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const TASKS = [
  'Read a.py and reply with only the names of the functions it defines, comma-separated.',
  'Read b.py and reply with only the names of the functions it defines, comma-separated.',
  'Read c.py and reply with only the names of the functions it defines, comma-separated.',
  'Read every .py file in this folder (a.py, b.py and c.py) and review each: what it does, and one bug or improvement, citing the line. 150 to 250 words in all.',
]
const list = TASKS.map((t, i) => `${i + 1}) ${t}`).join(' ')
const ask = 'Once you have all four results, reply with the function names in a.py, b.py and c.py, then the review.'
const PROMPT = {
  a: `Start four read-only sub-agents now with spawn_agent (writes: false), one per task below. Then call wait_for_agent for each of them, all in this same turn, before you reply. ${ask} Tasks: ${list}`,
  b: `Start four read-only sub-agents now with spawn_agent (writes: false), one per task below. Don't call wait_for_agent: reply at once with one line saying they've started, and end your turn. Their results come to you as messages. ${ask} Tasks: ${list}`,
}[option]
const lead = await call({ type: 'launch', kind, name: `lead-${option}`, workingDirectory: folder, readOnly: true })
const db = new DatabaseSync(dbPath, { readOnly: true })
const events = (agent) =>
  db.prepare('SELECT m.content_json AS j, m.created_at AS t FROM message m JOIN conversation c ON c.id = m.conversation_id WHERE c.agent_id = ? ORDER BY m.seq').all(agent).map((r) => ({ ...JSON.parse(r.j).event, at: r.t }))
const start = Date.now()
await call({ type: 'send', agent: lead.id, text: PROMPT })
let quietSince = 0, lastCount = -1, timedOut = false
for (;;) {
  await sleep(3000)
  const subs = agents.filter((a) => a.parent === lead.id)
  const finished = subs.filter((a) => events(a.id).some((e) => e.type === 'turnFinished'))
  // Allow anything that asks, so no run waits on a card.
  for (const a of [lead, ...subs]) {
    const evs = events(a.id)
    const resolved = new Set(evs.filter((e) => e.type === 'requestResolved').map((e) => e.id))
    for (const e of evs) if (e.type === 'request' && !resolved.has(e.request.id))
      await call({ type: 'respond', agent: a.id, request: e.request.id, answer: e.request.kind.type === 'question' ? { type: 'answers', answers: e.request.kind.questions.map(() => 'yes') } : { type: 'allow' } }).catch(() => undefined)
  }
  const me = agents.find((a) => a.id === lead.id)
  const count = events(lead.id).length
  if (count !== lastCount) { lastCount = count; quietSince = Date.now() }
  if (subs.length >= 4 && finished.length === subs.length && me?.status === 'idle' && Date.now() - quietSince > 20000) break
  if (Date.now() - start > 15 * 60 * 1000) { timedOut = true; break }
}
const subs = agents.filter((a) => a.parent === lead.id)
const sum = (agent) => events(agent).filter((e) => e.type === 'turnFinished' && e.usage).reduce((t, e) => ({ input: t.input + e.usage.input, cachedInput: t.cachedInput + e.usage.cachedInput, output: t.output + e.usage.output, turns: t.turns + 1 }), { input: 0, cachedInput: 0, output: 0, turns: 0 })
const leadEvents = events(lead.id)
const turns = leadEvents.filter((e) => e.type === 'turnStarted').length
const lastEnd = leadEvents.filter((e) => e.type === 'turnFinished').at(-1)?.at ?? Date.now()
// The final answer: the text of the lead's last turn.
const lastStart = leadEvents.findLastIndex((e) => e.type === 'turnStarted')
const answer = leadEvents.slice(lastStart).filter((e) => e.type === 'textDelta').map((e) => e.text).join('')
const names = ['area', 'perimeter', 'mean', 'median', 'mode', 'slugify', 'titlecase']
const total = (xs) => xs.reduce((t, u) => ({ input: t.input + u.input, cachedInput: t.cachedInput + u.cachedInput, output: t.output + u.output }), { input: 0, cachedInput: 0, output: 0 })
const leadUsage = sum(lead.id), subUsage = subs.map((a) => sum(a.id))
console.log(JSON.stringify({
  kind, option, timedOut, seconds: Math.round((lastEnd - start) / 1000), leadTurns: turns, subAgents: subs.length,
  lead: leadUsage, subs: total(subUsage), all: total([leadUsage, ...subUsage]),
  complete: names.every((x) => answer.includes(x)), missing: names.filter((x) => !answer.includes(x)), answerChars: answer.length,
}))
for (const a of [...subs, lead]) await call({ type: 'stop', agent: a.id }).catch(() => undefined)
process.exit(0)
