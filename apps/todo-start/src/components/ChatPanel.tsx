import { useEffect, useRef, useState } from 'react'
import { ThreadView } from '@praxem/react'
import { useThread } from '../praxem/hooks'
import { useThreadSelection, WORKSPACE_THREAD } from './ThreadSelection'
import { todoRenderers } from './renderers'

/**
 * A chat surface over the same thread machinery the Execute button uses.
 *
 * There is no separate chat API and no second transport: this sends a `text`
 * part instead of a `command` part, and the app's handler routes it to the
 * agent. Everything downstream — parts, projection, reconnect, replay — is the
 * code that was already there.
 *
 * The panel and the todo list are also not wired to each other. When the agent
 * creates a todo, the list updates because the invocation projected a resource
 * change, exactly as it would for a button.
 */
export function ChatPanel() {
  const [draft, setDraft] = useState('')
  const { selected, clear } = useThreadSelection()
  const thread = useThread({ id: selected.id })
  const endRef = useRef<HTMLDivElement>(null)

  // A run thread is a record of work, not a conversation: there is no handler
  // waiting on the other end, so offering a composer would be a lie.
  const isAssistant = selected.id === WORKSPACE_THREAD

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [thread.messages])

  const busy = thread.status === 'running'

  return (
    <aside className="chat-panel">
      <header className="chat-header">
        <span className="chat-title">{selected.label}</span>
        {busy ? <span className="badge badge-running">working</span> : null}
        <span className="spacer" />
        {isAssistant ? null : (
          <button className="link-button" onClick={clear}>
            ← Assistant
          </button>
        )}
      </header>

      <div className="chat-log">
        <ThreadView
          messages={thread.messages}
          renderers={todoRenderers}
          empty={
            <p className="chat-empty">
              {isAssistant
                ? 'Ask for something — “add a todo to renew the lease”, “what’s on the list?”, “run the first one”. It calls the same actions the buttons do.'
                : 'No runs yet. Execute the Todo to start one.'}
            </p>
          }
        />
        {thread.error ? <p className="chat-error">{thread.error.message}</p> : null}
        <div ref={endRef} />
      </div>

      {isAssistant ? (
        <form
          className="chat-composer"
          onSubmit={(event) => {
            event.preventDefault()
            const text = draft.trim()
            if (!text) return
            // Sending is optimistic — the message appears before the round trip.
            thread.send({ parts: [{ type: 'text', text }] })
            setDraft('')
          }}
        >
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="Ask the assistant…"
            aria-label="Message the assistant"
          />
          {busy ? (
            <button type="button" onClick={() => thread.stop()}>
              Stop
            </button>
          ) : (
            <button type="submit" disabled={!draft.trim()}>
              Send
            </button>
          )}
        </form>
      ) : busy ? (
        <div className="chat-composer">
          <button onClick={() => thread.stop()}>Stop this run</button>
        </div>
      ) : null}
    </aside>
  )
}
