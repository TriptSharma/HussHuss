import { useEffect, useRef, useState } from 'react'
import type { AgentCli, DoctorCheck, DoctorReport, FixAction } from '../preload/api'
import { type LineState, lineActions, lineState, summary, updateAction } from './setup-logic'
import { TerminalView } from './TerminalView'

const MARK: Record<LineState, string> = { pass: '✓', fail: '✕', warn: '!', optional: '–' }
const MARK_LABEL: Record<LineState, string> = { pass: 'Passed', fail: 'Needed', warn: 'Warning', optional: 'Optional' }

const message = (error: unknown) => (error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(error))

/**
 * The setup screen (I2): a checklist from agentd's `doctor`, each line with its fixes. Install and Sign in run in a
 * terminal shown here, only when clicked. `onReport` hears every new checklist (the window refreshes its agent kinds);
 * `done` closes the screen, `completed` saying whether everything needed was in place. `update` runs that CLI's update at
 * once (the status bar's CLI update item).
 */
export function Setup({ initial, update, onReport, done }: { initial?: DoctorReport; update?: AgentCli; onReport: (report: DoctorReport) => void; done: (completed: boolean) => void }) {
  const [report, setReport] = useState(initial)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [keying, setKeying] = useState(false)
  const [key, setKey] = useState('')
  const [terminal, setTerminal] = useState<{ id: string; command: string; update: boolean }>()
  const updating = useRef(update)

  const use = (next: DoctorReport | undefined) => {
    if (!next) return
    setReport(next)
    onReport(next)
  }
  const check = (rescan: boolean) => {
    setChecking(true)
    setError(undefined)
    window.husshuss
      .doctor(rescan)
      .then(use, (e: unknown) => setError(message(e)))
      .finally(() => setChecking(false))
  }
  useEffect(() => {
    if (!initial) check(false)
  }, [])

  const copy = (command: string) =>
    navigator.clipboard.writeText(command).then(
      () => setNotice(`Copied: ${command}`),
      () => setError("Couldn't copy the command"),
    )
  const act = (line: DoctorCheck, action: FixAction) => {
    setError(undefined)
    setNotice(undefined)
    if (action.kind === 'geminiKey') setKeying(true)
    else if (action.kind === 'choosePath') window.husshuss.choosePath(action.tool).then(use, (e: unknown) => setError(message(e)))
    else if (action.kind === 'moveToApplications')
      window.husshuss.moveToApplications().then((moved) => !moved && setNotice('Not moved. You can also drag HussHuss to Applications in Finder and open it from there.'), (e: unknown) => setError(message(e)))
    else
      window.husshuss.runFix(line.id, action.id).then(
        (id) => setTerminal({ id, command: action.command, update: action.kind === 'update' }),
        (e: unknown) => setError(`${message(e)}`),
      )
  }
  // Opened to update a CLI: run it once the checklist offers it.
  useEffect(() => {
    const line = report?.checks.find((c) => c.id === updating.current)
    const action = report && updating.current && updateAction(report, updating.current)
    if (!line || !action) return
    updating.current = undefined
    act(line, action)
  }, [report])

  const saveKey = () => {
    setError(undefined)
    window.husshuss.setGeminiKey(key).then(
      (next) => {
        use(next)
        setKey('')
        setKeying(false)
      },
      (e: unknown) => setError(message(e)),
    )
  }

  return (
    <main className="chat setup-screen">
      <header className="titlebar">Set up HussHuss</header>
      <div className="transcript">
        <div className="column setup-list">
          <p>HussHuss runs Claude Code, Codex and Antigravity for you, each in its own tmux window. It needs tmux, git, and at least one of the three CLIs, signed in.</p>
          {!report && !error && <p className="muted">Checking…</p>}
          {report && (
            <ul className="checks">
              {report.checks.map((line) => {
                const state = lineState(line)
                const commands = lineActions(line).filter((a): a is Extract<FixAction, { command: string }> => 'command' in a)
                return (
                  <li key={line.id} className={`check ${state}`}>
                    <span className="mark" role="img" aria-label={MARK_LABEL[state]}>
                      {MARK[state]}
                    </span>
                    <div className="check-body">
                      <p>
                        <strong>{line.title}</strong>
                        {!line.required && state !== 'pass' && <span className="muted"> · optional</span>}
                      </p>
                      <p className="muted">{line.message}</p>
                      {line.status !== 'ok' &&
                        commands.map((action) => (
                          <p key={action.id} className="command">
                            <code>{action.command}</code>
                            <button type="button" onClick={() => void copy(action.command)}>
                              Copy
                            </button>
                          </p>
                        ))}
                      {keying && line.id === 'agy-signin' && (
                        <form
                          className="command key-form"
                          onSubmit={(e) => {
                            e.preventDefault()
                            saveKey()
                          }}
                        >
                          <input type="password" autoComplete="off" spellCheck={false} aria-label="Gemini API key" placeholder="Paste your Gemini API key" value={key} onChange={(e) => setKey(e.target.value)} />
                          <button type="submit" disabled={!key.trim()}>
                            Save key
                          </button>
                          <button type="button" onClick={() => (setKey(''), setKeying(false))}>
                            Cancel
                          </button>
                          <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">
                            Get a key
                          </a>
                        </form>
                      )}
                      <p className="check-actions">
                        {lineActions(line).map((action) => (
                          <button key={action.id} type="button" title={'command' in action ? `Runs ${action.command} in a terminal here` : undefined} onClick={() => act(line, action)}>
                            {line.status === 'ok' && action.kind === 'signIn' ? 'Sign in again' : line.status === 'ok' && action.kind === 'geminiKey' ? 'Replace key…' : action.label}
                          </button>
                        ))}
                      </p>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
          {error && <p className="notice error">{error}</p>}
          {notice && <p className="notice">{notice}</p>}
        </div>
      </div>
      {terminal && (
        <section className="setup-terminal" aria-label="Setup terminal">
          <p className="setup-terminal-bar">
            <code>{terminal.command}</code>
            <span className="muted">When it's finished, click Check again.</span>
            <button
              type="button"
              onClick={() => {
                setTerminal(undefined)
                // After an update, look for the CLIs again so their versions (and the status bar) catch up.
                if (terminal.update) check(true)
              }}
            >
              Hide
            </button>
          </p>
          <TerminalView key={terminal.id} agent={terminal.id} label="Setup terminal" />
        </section>
      )}
      <footer className="setup-footer column">
        <span className="muted">{report ? summary(report) : ''}</span>
        <button type="button" disabled={checking} onClick={() => check(true)}>
          {checking ? 'Checking…' : 'Check again'}
        </button>
        {report?.ready ? (
          <button type="button" onClick={() => done(true)}>
            Start
          </button>
        ) : (
          <button type="button" title="Close this screen. It comes back while no CLI is ready." onClick={() => done(false)}>
            Not now
          </button>
        )}
      </footer>
    </main>
  )
}
