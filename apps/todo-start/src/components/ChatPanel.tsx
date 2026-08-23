import { useEffect, useRef, useState } from 'react'
import { PartRenderer } from '@noda/react'
import { useThread } from '../noda/hooks'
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
export function ChatPanel({ threadId }: { threadId: string }) {
  const [draft, setDraft] = useState('')
  const thread = useThread({ id: threadId })
  const endRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [thread.messages])

  const busy = thread.status === 'running'

  return (
    <aside className="chat-panel">
      <header className="chat-header">
        <span className="chat-title">Assistant</span>
        {busy ? <span className="badge badge-running">working</span> : null}
      </header>

      <div className="chat-log">
        {thread.messages.length === 0 ? (
          <p className="chat-empty">
            Ask for something — “add a todo to renew the lease”, “what’s on the list?”, “run the
            first one”. It calls the same actions the buttons do.
          </p>
        ) : (
          thread.messages.map((message) => (
            <article key={message.id} className={`message message-${message.role}`}>
              <span className="message-role">{message.role}</span>
              {message.parts.map((part) => (
                <PartRenderer key={part.id} part={part} renderers={todoRenderers} />
              ))}
              {message.error ? <p className="chat-error">{message.error.message}</p> : null}
            </article>
          ))
        )}
        {thread.error ? <p className="chat-error">{thread.error.message}</p> : null}
        <div ref={endRef} />
      </div>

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
    </aside>
  )
}
