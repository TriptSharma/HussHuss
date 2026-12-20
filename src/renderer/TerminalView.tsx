import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { useEffect, useRef } from 'react'

/** The agent's tmux pane (or a setup terminal's, I2), live: what `tmux attach` would show, with keys going straight to the pane. */
export function TerminalView({ agent, label = 'Agent terminal' }: { agent: string; label?: string }) {
  const host = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = host.current!
    // xterm draws its own background and ignores a transparent one, so it takes the window's (T41).
    // shortcut: read once, so switching between light and dark mode keeps the old colours until the view reopens.
    const { color, backgroundColor } = getComputedStyle(element)
    const term = new Terminal({
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      fontSize: 12,
      theme: { background: backgroundColor, foreground: color, cursor: color },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(element)
    fit.fit()

    let close: (() => void) | undefined
    let gone = false
    window.husshuss.openTerminal(agent, term.cols, term.rows, (data) => term.write(data)).then(
      (closeView) => (gone ? closeView() : (close = closeView)),
      (error: unknown) => term.write(`\r\n${error instanceof Error ? error.message : String(error)}\r\n`),
    )
    const input = term.onData((data) => window.husshuss.terminalInput(agent, data))
    const resize = term.onResize(({ cols, rows }) => window.husshuss.resizeTerminal(agent, cols, rows))
    const observer = new ResizeObserver(() => fit.fit())
    observer.observe(element)
    term.focus()
    return () => {
      gone = true
      observer.disconnect()
      input.dispose()
      resize.dispose()
      close?.()
      term.dispose()
    }
  }, [agent])
  return <div ref={host} className="terminal" role="region" aria-label={label} />
}
