import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { tempDir, waitUntil } from '../../test/helpers'
import { PaneView, unescapeOutput } from './pane-view'
import { TmuxServer } from './server'
import { Tmux, locateTmux } from './tmux'

describe('unescapeOutput', () => {
  it('turns octal escapes back into bytes and keeps the rest', () => {
    expect(unescapeOutput(Buffer.from('ab\\015\\012\\134x é'))).toEqual(Buffer.from('ab\r\n\\x é'))
  })
})

describe.skipIf(!locateTmux())('PaneView', () => {
  const config = resolve(__dirname, '../../../config/tmux.conf')
  const server = new TmuxServer(new Tmux(config, `husshuss-test-${randomUUID().slice(0, 8)}`))
  afterEach(() => server.kill())

  it('shows the screen, streams output, takes keys and resizes', async () => {
    const dir = await tempDir('pane view')
    const command = ['/bin/sh', '-c', "printf 'hello \\033[31mred\\033[0m é\\n'; exec cat"]
    const window = await server.createWindow({ agentID: 'a1', name: 'cat', command, directory: dir.path })
    await waitUntil('printed', async () => (await server.capture(window)).includes('hello'))

    let out = Buffer.alloc(0)
    let closed = false
    const view = await PaneView.open(server, window, 60, 10, (bytes) => (out = Buffer.concat([out, bytes])), () => (closed = true))
    expect(out.toString()).toMatch(/^\x1b\[0m\x1b\[H\x1b\[2Jhello \x1b\[31mred/)
    expect(out.toString()).toContain('é')
    expect(out.toString()).toMatch(/\x1b\[2;1H$/) // cursor at the start of the second line

    view.input(Buffer.from('typed\r'))
    await waitUntil('echo', () => out.toString().includes('typed'))
    view.resize(50, 8)
    const size = () => server.tmux.run(['display', '-p', '-t', window, '#{window_width}x#{window_height}'])
    await waitUntil('resize', async () => (await size()).trim() === '50x8')
    expect(() => view.resize(0, 8)).toThrow('bad terminal size')

    await view.close()
    expect(closed).toBe(true)
    await waitUntil('view session gone', async () => (await server.tmux.run(['list-sessions', '-F', '#S'])) === 'agents\n')
    await expect(PaneView.open(server, '@999', 60, 10, () => undefined, () => undefined)).rejects.toThrow('no tmux window @999')
    await dir.remove()
  })

  it("keeps a finished window's first line, which tmux scrolls off the screen for its \"Pane is dead\" line", async () => {
    const dir = await tempDir('pane view dead')
    const window = await server.createWindow({ agentID: 'a2', name: 'done', command: ['/bin/sh', '-c', 'echo first; echo last'], directory: dir.path })
    await waitUntil('dead', async () => (await server.tmux.run(['display', '-p', '-t', window, '#{pane_dead}'])).trim() === '1')
    let out = ''
    const view = await PaneView.open(server, window, 60, 10, (bytes) => (out += bytes.toString()), () => undefined)
    expect(out).toMatch(/first\r\nlast/)
    await view.close()
    await dir.remove()
  })

  it('shows the last lines of a command that ends while you watch, which tmux drops from the stream', async () => {
    const dir = await tempDir('pane view ends')
    const window = await server.createWindow({ agentID: 'a3', name: 'ends', command: ['/bin/sh', '-c', 'read go; seq 1 3000; echo LAST'], directory: dir.path })
    let out = ''
    const view = await PaneView.open(server, window, 60, 10, (bytes) => (out += bytes.toString()), () => undefined)
    view.input(Buffer.from('\r'))
    await waitUntil('drawn again', () => out.includes('\x1b[3J'))
    // Drawn again from an empty view, so nothing shows twice.
    expect(out.slice(out.lastIndexOf('\x1b[3J'))).toMatch(/\b2999\r\n3000\r\nLAST/)
    await view.close()
    await dir.remove()
  })
})
