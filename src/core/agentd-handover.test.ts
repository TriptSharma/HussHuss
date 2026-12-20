import { connect } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterAll, expect, test } from 'vitest'
import { RUNNER_PROTOCOL, RunnerHub } from './agent/runner-link'
import { bundleGuard, handover } from './agentd-handover'

const ours = { stamp: 'new', runnerProtocol: 2 }

test('replaces an agentd of another build at once only when its runner protocol matches (I5)', () => {
  expect(handover(ours, { stamp: 'new', kinds: [], runnerProtocol: 1, running: 3 })).toEqual({ action: 'adopt' })
  expect(handover(ours, { stamp: 'old', kinds: [], runnerProtocol: 2, running: 3 })).toEqual({ action: 'replace' })
  // Another protocol: wait while agents run, replace once none do.
  expect(handover(ours, { stamp: 'old', kinds: [], runnerProtocol: 1, running: 3 })).toEqual({ action: 'wait', running: 3 })
  expect(handover(ours, { stamp: 'old', kinds: [], runnerProtocol: 1, running: 0 })).toEqual({ action: 'replace' })
  // An agentd from before I5 says neither: it speaks protocol 1, and the agent list gives the count.
  expect(handover({ stamp: 'new', runnerProtocol: 1 }, { stamp: 'old', kinds: [] }, 2)).toEqual({ action: 'replace' })
  expect(handover(ours, { stamp: 'old', kinds: [] }, 2)).toEqual({ action: 'wait', running: 2 })
  expect(handover(ours, { stamp: 'old', kinds: [] })).toEqual({ action: 'replace' })
})

test("agentd's bundle guard refuses new runners once its executable was replaced", () => {
  let inode = 1
  const guard = bundleGuard('/Applications/HussHuss.app/Contents/MacOS/HussHuss', () => ({ ino: inode, dev: 7 }))
  expect(guard()).toBeUndefined()
  inode = 2 // the update moved a new bundle in
  expect(guard()).toMatch(/HussHuss was updated/)
  // A missing executable mid-swap isn't a replacement yet, and one never found can't be checked.
  expect(bundleGuard('/x', () => ({ ino: 1, dev: 1 })).call(null)).toBeUndefined()
  const missing = bundleGuard('/x', () => undefined)
  expect(missing()).toBeUndefined()
})

const folder = mkdtempSync(join(tmpdir(), 'husshuss-hub-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

test('the runner hub turns away runners of another protocol version', async () => {
  const hub = new RunnerHub(join(folder, 'r.sock'))
  await hub.listen()
  const hello = (line: object) =>
    new Promise<string | undefined>((resolve) => {
      const socket = connect(hub.path, () => socket.write(JSON.stringify(line) + '\n'))
      createInterface({ input: socket }).once('line', (welcome) => (socket.destroy(), resolve(welcome)))
      socket.on('close', () => resolve(undefined))
      socket.on('error', () => undefined)
    })
  void hub.expect('a', { token: 't' })
  expect(await hello({ hello: 'a', protocol: RUNNER_PROTOCOL + 1 })).toBeUndefined()
  expect(await hello({ hello: 'a', protocol: RUNNER_PROTOCOL })).toBe('{"token":"t"}')
  // Runners from before I5 sent no version: they speak 1.
  void hub.expect('b', {})
  expect(await hello({ hello: 'b' })).toBe(RUNNER_PROTOCOL === 1 ? '{}' : undefined)
  await hub.close()
})
