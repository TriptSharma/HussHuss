import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { tempDir, waitUntil } from '../../test/helpers'
import { TMUX_SOCKET } from '../identity'
import { type TmuxEvent, TmuxControlClient, TmuxControlParser } from './control'
import { TmuxServer } from './server'
import { Tmux, bundledTmux, locateTmux, shellCommand } from './tmux'

describe('bundledTmux', () => {
  it('finds an executable bin/tmux in the resources folder, and nothing else', async () => {
    const dir = await tempDir('resources')
    try {
      expect(bundledTmux(dir.path)).toBeUndefined()
      mkdirSync(join(dir.path, 'bin'))
      const tmux = join(dir.path, 'bin', 'tmux')
      writeFileSync(tmux, '#!/bin/sh\n')
      expect(bundledTmux(dir.path)).toBeUndefined() // not executable
      chmodSync(tmux, 0o755)
      expect(bundledTmux(dir.path)).toBe(tmux)
    } finally {
      await dir.remove()
    }
  })
})

describe('TmuxControlParser', () => {
  it('reads lifecycle notifications and skips command replies', () => {
    const parser = new TmuxControlParser()
    const lines = [
      '%begin 1796364281 324 0',
      '%window-add @9', // inside a command reply: not a notification
      '%end 1796364281 324 0',
      '%session-changed $0 agents',
      '%window-add @1',
      '%subscription-changed dead $0 @1 1 %1 : 0 ',
      '%subscription-changed dead $0 @1 1 %1 : 1 3',
      '%subscription-changed other $0 @1 1 %1 : 1 3',
      '%window-renamed @0 home 2',
      '%window-close @1',
      '%exit',
    ]
    expect(lines.map((line) => parser.feed(line)).filter(Boolean)).toEqual([
      { type: 'windowAdded', window: '@1' },
      { type: 'paneDied', window: '@1', exitStatus: 3 },
      { type: 'windowRenamed', window: '@0', name: 'home 2' },
      { type: 'windowClosed', window: '@1' },
      { type: 'exited' },
    ])
  })

  it('quotes arguments for the shell', () => {
    expect(shellCommand(['/a b/run', "it's"])).toBe(`exec '/a b/run' 'it'\\''s'`)
  })

  it('names the socket after the app', () => {
    expect(TMUX_SOCKET).toBe('husshuss')
  })
})

// Real tmux: each test gets its own server socket and a temp folder with a space in its name.
describe.skipIf(!locateTmux())('TmuxServer', () => {
  const config = resolve(__dirname, '../../../config/tmux.conf')
  let server: TmuxServer
  let dir: { path: string; remove: () => Promise<void> }

  beforeEach(async () => {
    server = new TmuxServer(new Tmux(config, `husshuss-test-${randomUUID().slice(0, 8)}`))
    dir = await tempDir('tmux test')
  })

  afterEach(async () => {
    await server.kill()
    await dir.remove()
  })

  async function contents(name: string): Promise<string> {
    const path = join(dir.path, name)
    await waitUntil(`${name} written`, () => existsSync(path))
    await new Promise((resolve) => setTimeout(resolve, 100)) // let the writer finish
    return readFileSync(path, 'utf8')
  }

  it('uses its own config', async () => {
    await server.start()
    expect(await server.tmux.run(['show-options', '-gv', 'history-limit'])).toBe('50000\n')
    expect(await server.tmux.run(['show-options', '-gv', 'remain-on-exit'])).toBe('on\n')
  })

  it('gives a window its directory, environment and exact arguments', async () => {
    const tricky = `it's a "test" with  spaces`
    await server.createWindow({
      agentID: 'a1',
      name: 'worker',
      command: ['/bin/sh', '-c', `printf '%s|%s|%s' "$FOO" "$(pwd)" "$1" > out.txt; exec sleep 30`, 'sh', tricky],
      directory: dir.path,
      environment: { FOO: 'bar baz' },
    })
    const [foo, pwd, arg] = (await contents('out.txt')).split('|')
    expect(foo).toBe('bar baz')
    expect(pwd?.endsWith(basename(dir.path))).toBe(true)
    expect(arg).toBe(tricky)
  })

  it('lists and kills windows', async () => {
    const id = await server.createWindow({ agentID: 'a2', name: 'worker', command: ['sleep', '30'], directory: dir.path })
    const windows = await server.windows()
    expect(windows.find((w) => w.id === id)).toEqual({ id, name: 'worker', agentID: 'a2', isDead: false, exitStatus: undefined })
    expect(windows.some((w) => w.name === 'home' && w.agentID === undefined)).toBe(true)
    await server.killWindow(id)
    expect((await server.windows()).some((w) => w.id === id)).toBe(false)
  })

  it('keeps a dead pane with its exit status', async () => {
    const id = await server.createWindow({ agentID: 'a3', name: 'crash', command: ['/bin/sh', '-c', 'exit 3'], directory: dir.path })
    await waitUntil('pane dead', async () => (await server.windows()).find((w) => w.id === id)?.isDead === true)
    expect((await server.windows()).find((w) => w.id === id)?.exitStatus).toBe(3)
  })

  it('pastes text into the program', async () => {
    const text = `pasted "text" with 'quotes' ` + 'x'.repeat(500)
    const id = await server.createWindow({
      agentID: 'a4',
      name: 'reader',
      command: ['/bin/sh', '-c', `IFS= read -r line; printf '%s' "$line" > in.txt; exec sleep 30`],
      directory: dir.path,
    })
    await server.paste(text, id, true)
    expect(await contents('in.txt')).toBe(text)
  })

  it('reports window lifecycle in control mode', async () => {
    const client = await TmuxControlClient.attach(server)
    const seen: TmuxEvent[] = []
    void (async () => {
      for await (const event of client.events) seen.push(event)
    })()
    const has = (event: TmuxEvent) => () => seen.some((e) => JSON.stringify(e) === JSON.stringify(event))

    const id = await server.createWindow({ agentID: 'a5', name: 'short', command: ['/bin/sh', '-c', 'sleep 0.5; exit 4'], directory: dir.path })
    await waitUntil('window added', has({ type: 'windowAdded', window: id }))
    await waitUntil('pane died', has({ type: 'paneDied', window: id, exitStatus: 4 }))
    await server.killWindow(id)
    await waitUntil('window closed', has({ type: 'windowClosed', window: id }))
    await server.kill()
    await waitUntil('server exit reported', has({ type: 'exited' }))
    await client.close()
  })
})
