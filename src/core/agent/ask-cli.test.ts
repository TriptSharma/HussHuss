import { expect, it } from 'vitest'
import { askCli } from './ask-cli'

/** A CLI that answers each line with its `say` field, or exits. */
const script = `require('readline').createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l); if (m.exit) process.exit(3); console.log('not JSON'); console.log(JSON.stringify(m)) })`
const node = [process.execPath, '-e', script]
const env = { ELECTRON_RUN_AS_NODE: '1' }

it("resolves with the answer it's waiting for, and rejects when none comes", async () => {
  const pick = (m: { id: number; bad?: boolean }) => {
    if (m.bad) throw new Error('refused')
    return m.id === 2 ? m : undefined
  }
  expect(await askCli(node, [{ id: 1 }, { id: 2 }], pick, env)).toEqual({ id: 2 })
  await expect(askCli(node, [{ id: 1, bad: true }], pick, env)).rejects.toThrow('refused')
  await expect(askCli(node, [{ exit: true }], pick, env)).rejects.toThrow('exited with status 3')
  await expect(askCli(node, [{ id: 1 }], pick, env, 300)).rejects.toThrow('no answer in 0.3s')
  await expect(askCli(['/nowhere/cli'], [], pick)).rejects.toThrow('ENOENT')
})
