import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import type { AgentStatus } from '../core/agent/interface'
import { ChatItem } from './ChatItem'
import { emptyTranscript, reduce } from './transcript'

const STATUS_LABEL: Record<AgentStatus, string> = {
  idle: 'Idle',
  running: 'Working',
  waitingInput: 'Waiting for you',
  waitingPermission: 'Needs permission',
  done: 'Ended',
  failed: 'Failed',
}

export function App() {
  const [transcript, dispatch] = useReducer(reduce, emptyTranscript)
  useEffect(() => window.husshuss.attach(dispatch), [])
  const { items, status } = transcript
  const turnRunning = status === 'running' || status === 'waitingInput' || status === 'waitingPermission'
  const fail = (error: unknown) => dispatch({ error: error instanceof Error ? error.message : String(error) })

  // Follow new output only while the view is scrolled to the bottom.
  const scroller = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  useLayoutEffect(() => {
    if (atBottom.current) scroller.current?.scrollTo({ top: scroller.current.scrollHeight })
  }, [items])

  return (
    <div className="app">
      <aside className="sidebar">
        <p>Fake agent</p>
      </aside>
      <main className="chat">
        <header className="titlebar">
          <span className={`dot ${status}`} aria-hidden />
          {STATUS_LABEL[status]}
        </header>
        <div
          ref={scroller}
          className="transcript"
          onScroll={({ currentTarget: el }) => (atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40)}
        >
          <div className="column">
            {items.length === 0 && <p className="muted">Try “reply hi”, “slow”, “tool” or “permission”.</p>}
            {items.map((item) => (
              <ChatItem key={item.key} item={item} />
            ))}
          </div>
        </div>
        <Composer
          turnRunning={turnRunning}
          send={(text) => {
            atBottom.current = true
            return window.husshuss.send(text)
          }}
          stop={() => window.husshuss.interrupt().catch(fail)}
          fail={fail}
        />
      </main>
    </div>
  )
}

interface ComposerProps {
  turnRunning: boolean
  send: (text: string) => Promise<void>
  stop: () => void
  fail: (error: unknown) => void
}

/** Enter sends (also mid-turn: the agent queues it), Shift+Enter adds a line. */
function Composer({ turnRunning, send, stop, fail }: ComposerProps) {
  const [text, setText] = useState('')
  const submit = () => {
    if (text.trim() === '') return
    setText('')
    send(text).catch((error: unknown) => {
      setText((current) => current || text)
      fail(error)
    })
  }
  return (
    <form
      className="composer column"
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <textarea
        aria-label="Message"
        placeholder="Message the agent"
        rows={1}
        autoFocus
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            submit()
          }
        }}
      />
      {turnRunning ? (
        <button type="button" onClick={stop}>
          Stop
        </button>
      ) : (
        <button type="submit" disabled={text.trim() === ''}>
          Send
        </button>
      )}
    </form>
  )
}
