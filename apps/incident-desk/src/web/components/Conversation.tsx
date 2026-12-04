import { definePartRenderers, ThreadView } from '@praxem/react'
import { useEffect, useRef, useState } from 'react'
import type { Incident } from '../../domain/schema'
import type { DeskApp } from '../../server/app'
import { useThread } from '../client'
import { ApprovalReview } from './ApprovalReview'

/**
 * What the conversation renders beyond prose. The approval card is the same
 * component the workspace uses, mounted by id: the message says an approval
 * was requested, and the card shows where it stands now.
 */
const renderers = definePartRenderers<DeskApp>({
  'remediation.review': ({ approvalId }) => <ApprovalReview id={approvalId} />,
  'incidents.progress': ({ message }) => (
    <p className="status-line">
      <span className="spinner" aria-hidden="true" />
      {message}
    </p>
  ),
  // Which action answered matters while it is working, not afterwards: the
  // record it touched is on screen, and the prose says what it did.
  action: ({ status }) =>
    status === 'running' ? (
      <p className="status-line">
        <span className="spinner" aria-hidden="true" />
        Working
      </p>
    ) : null,
  fallback: () => null,
})

const suggestions = [
  'What should we do?',
  'The last deploy broke it — roll back',
  'The database is saturated',
]

export function Conversation({ incident }: { incident: Incident }) {
  const thread = useThread({ id: incident.threadId })
  const [draft, setDraft] = useState('')
  const end = useRef<HTMLDivElement>(null)
  const busy = thread.status === 'running'

  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' })
  }, [thread.messages])

  const send = (text: string) => {
    if (!text.trim()) return
    thread.send({ parts: [{ type: 'text', text: text.trim() }] })
    setDraft('')
  }

  return (
    <aside className="conversation" aria-label="Conversation">
      <header className="panel-head">
        <h2>Investigator</h2>
        {busy ? <span className="pill pill-running">working</span> : null}
      </header>
      <div className="log">
        <ThreadView
          messages={thread.messages}
          renderers={renderers}
          empty={
            <div className="empty">
              <p>
                Ask the investigator. It proposes a plan and requests approval with the same actions
                as the buttons beside it, but it cannot approve.
              </p>
              <div className="suggestions">
                {suggestions.map((text) => (
                  <button key={text} className="quiet" onClick={() => send(text)}>
                    {text}
                  </button>
                ))}
              </div>
            </div>
          }
        />
        {thread.error ? <p className="refusal">{thread.error.message}</p> : null}
        <div ref={end} />
      </div>
      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault()
          send(draft)
        }}
      >
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Message the investigator…"
          aria-label="Message the investigator"
        />
        {busy ? (
          <button type="button" onClick={() => thread.stop()}>
            Stop
          </button>
        ) : (
          <button className="primary" disabled={!draft.trim()}>
            Send
          </button>
        )}
      </form>
    </aside>
  )
}
