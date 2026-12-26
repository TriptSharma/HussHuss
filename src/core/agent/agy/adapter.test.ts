import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { TmuxServer, WindowOptions } from '../../tmux/server'
import { configFor } from '../../../test/agent-harness'
import { type RunnerLink, RunnerHub, RunnerSession } from '../runner-link'
import { AgyAdapter, SETTINGS, agentFile, modelChoices } from './adapter'
import { GEMINI_KEY_HOME_ENV, writeGeminiKey } from './key'

const KEY = 'AIzaTestKey-not-real'

/** An adapter whose tmux records the window it was asked for, then fails: the command line is all these tests need. */
function setup({ key = true, mcp = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'husshuss-agy-'))
  if (key) writeGeminiKey(home, KEY)
  const windows: WindowOptions[] = []
  const tmux = {
    createWindow: async (options: WindowOptions) => {
      windows.push(options)
      throw new Error('no tmux here')
    },
  } as unknown as TmuxServer
  const hub = new RunnerHub(join(tmpdir(), 'husshuss-agy-unused.sock'))
  const adapter = new AgyAdapter({ tmux, hub, script: '/runner.js', agy: '/bin/agy', home, ...(mcp ? { mcp: { script: '/mcp.js', socket: '/control.sock' } } : {}) })
  return { adapter, home, windows }
}

/** The window's command: the runner's options, then the CLI after `--`. */
function parse(window: WindowOptions) {
  const split = window.command.indexOf('--')
  const runner = window.command.slice(0, split)
  return { cli: window.command.slice(split + 1), start: JSON.parse(runner[runner.indexOf('--start') + 1]!), protocol: runner[runner.indexOf('--protocol') + 1] }
}

describe('AgyAdapter (G3)', () => {
  it('launches agy acp in its own folder with a custom agent, the key only in a file the runner reads', async () => {
    const { adapter, home, windows } = setup()
    const config = configFor('/work')
    await expect(adapter.launch({ ...config, instructions: 'Be brief.', model: 'gemini-4-hydrogen', effort: 'low' })).rejects.toMatchObject({ code: 'launchFailed' })
    const [window] = windows
    const { cli, start, protocol } = parse(window!)
    expect(protocol).toBe('agy')
    expect(cli).toEqual(['/bin/agy', 'acp', '--disable-telemetry', '--gemini-dir', home, '--log-file', join(home, 'logs', `${config.agentID}.log`), '--agent', 'husshuss-writer'])
    expect(start).toMatchObject({ method: 'session/new', instructions: expect.stringContaining('Be brief.'), model: 'gemini-4-hydrogen', effort: 'low' })
    expect(start.instructions).toContain('call_mcp_tool directly with ServerName="husshuss", ToolName="run_command"')
    expect(start.instructions).toContain('"required":["command"]')
    expect(start.mcpServers).toEqual([
      {
        name: 'husshuss',
        command: process.execPath,
        args: ['/mcp.js'],
        env: [
          { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
          { name: 'HUSSHUSS_COMMANDS', value: '1' },
          { name: 'HUSSHUSS_CONTROL', value: '/control.sock' },
        ],
      },
    ])
    // Never the key or the agent's token: tmux gets the environment as arguments too.
    expect(window!.environment?.[GEMINI_KEY_HOME_ENV]).toBe(home)
    expect(JSON.stringify(window)).not.toContain(KEY)
    expect(JSON.stringify(window)).not.toContain(config.agentToken)
  })

  it('writes the shared settings and one custom agent per role, without sub-agent tools or ask_question', async () => {
    const { adapter, home } = setup()
    await adapter.launch(configFor('/work')).catch(() => undefined)
    expect(JSON.parse(readFileSync(join(home, 'antigravity-cli/settings.json'), 'utf8'))).toEqual({
      modelProvider: 'gemini',
      agentMode: '',
      permissions: { ask: ['write_file(*)'], allow: ['mcp(husshuss/*)'] },
    })
    const tools = (agent: 'writer' | 'writer-shell' | 'reader') => /tools: \[(.*)\]/.exec(readFileSync(join(home, 'agents', `husshuss-${agent}.md`), 'utf8'))![1]!.split(', ')
    expect(tools('writer')).toEqual(['read_file', 'write_file', 'edit_file', 'search_web', 'manage_task', 'update_steps'])
    expect(tools('writer-shell')).toContain('run_command')
    expect(tools('reader')).toEqual(['read_file', 'search_web', 'manage_task', 'update_steps'])
    for (const agent of ['writer', 'writer-shell', 'reader'] as const) {
      const file = agentFile(agent)
      expect(file).toMatch(new RegExp(`^---\\nname: husshuss-${agent}\\n`))
      expect(file).toContain('\nskills: []\n')
      expect(tools(agent)).not.toContain('ask_question')
      expect(tools(agent).filter((t) => /subagent|swarm|workflow|schedule|send_message/.test(t))).toEqual([])
    }
    // Your edits to the shared file go: every agent there runs on the same settings.
    writeFileSync(join(home, 'antigravity-cli/settings.json'), '{}')
    await adapter.launch(configFor('/work')).catch(() => undefined)
    expect(JSON.parse(readFileSync(join(home, 'antigravity-cli/settings.json'), 'utf8'))).toEqual(SETTINGS)
  })

  it('picks the read-only agent, and the one with its own shell without the app tools', async () => {
    const reader = setup()
    await reader.adapter.launch({ ...configFor('/work'), readOnly: true }).catch(() => undefined)
    const { cli, start } = parse(reader.windows[0]!)
    expect(cli.at(-1)).toBe('husshuss-reader')
    expect(start.instructions).toBeUndefined()
    expect(start.mcpServers[0].env).toContainEqual({ name: 'HUSSHUSS_COMMANDS', value: '0' })

    const shell = setup({ mcp: false })
    await shell.adapter.launch(configFor('/work')).catch(() => undefined)
    expect(parse(shell.windows[0]!).cli.at(-1)).toBe('husshuss-writer-shell')
    expect(parse(shell.windows[0]!).start.instructions).toBeUndefined()
    expect(parse(shell.windows[0]!).start.mcpServers).toEqual([])
  })

  it('refuses to launch without a stored key, pointing at the setup screen', async () => {
    const { adapter, windows } = setup({ key: false })
    await expect(adapter.launch(configFor('/work'))).rejects.toMatchObject({ code: 'launchFailed', message: expect.stringContaining('setup screen') })
    expect(windows).toEqual([])
    expect(await adapter.listModels()).toEqual([])
  })

  it('resumes and forks by session id, at a step id', async () => {
    const { adapter, windows } = setup()
    await adapter.resume({ kind: 'agy', id: 's1' }, configFor('/work')).catch(() => undefined)
    await adapter.fork({ kind: 'agy', id: 's1' }, 'step-4', configFor('/work')).catch(() => undefined)
    expect(parse(windows[0]!).start).toMatchObject({ method: 'session/resume', sessionId: 's1' })
    expect(parse(windows[1]!).start).toMatchObject({ method: 'session/fork', sessionId: 's1', messageId: 'step-4' })
    expect(() => adapter.fork({ kind: 'agy', id: 's1' }, 'msg_1', configFor('/work'))).toThrow(expect.objectContaining({ code: 'unknownMessage' }))
  })

  it("lists agy's model families with their thinking levels as efforts", () => {
    const available = ['gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low', 'gemini-3.1-pro-high', 'gemini-3.1-pro-low', 'odd-model']
    const names: Record<string, string> = { 'gemini-4-neon-high': 'Gemini 4 Neon (High)', 'gemini-3.1-pro-low': 'Gemini 3.1 Pro (Low)' }
    expect(modelChoices({ availableModels: available.map((modelId) => ({ modelId, name: names[modelId] })), currentModelId: 'gemini-4-neon-high' })).toEqual([
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], isDefault: true, defaultEffort: 'high' },
      { id: 'gemini-3.1-pro', label: 'Gemini 3.1 Pro', efforts: ['low', 'high'] },
      { id: 'odd-model', label: 'odd-model', efforts: [] },
    ])
  })
})

describe("agy's start errors", () => {
  /** A runner link that reports `startFailed`. */
  async function startFailure(message: string) {
    const lines = new EventEmitter()
    const socket = { on: () => socket, write: () => true, destroy: () => undefined }
    const session = new RunnerSession({ kind: 'agy', id: '' }, new Set(), async () => undefined)
    session.attach({ socket, lines, configures: true } as unknown as RunnerLink)
    lines.emit('line', JSON.stringify({ startFailed: message }))
    return session.started.catch((error: unknown) => error)
  }

  it('maps an unknown session or step to unknownSession or unknownMessage', async () => {
    expect(await startFailure('Session not found: 0000')).toMatchObject({ code: 'unknownSession' }) // session/fork, -32002
    expect(await startFailure('Failed to read session 0000; retry, or load it with session/load')).toMatchObject({ code: 'unknownSession' }) // session/resume, -32603
    expect(await startFailure('Failed to fork session s1: invalid_argument: conversation s1 has no step 99 to fork at')).toMatchObject({ code: 'unknownMessage' }) // -32602
    expect(await startFailure('Unknown model ID: bogus')).toMatchObject({ code: 'launchFailed' })
  })
})
