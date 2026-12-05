'use client'

import type { App, BuiltinParts } from '@praxem/core'
import type { MessagePartWire, ThreadRole } from '@praxem/protocol'
import type { ComponentType, ReactNode } from 'react'
import { PartRenderer, type PartRenderers } from './parts'

/**
 * A thread, rendered as a conversation.
 *
 * The runtime's activity **is** the transcript. Whether work was started by a
 * click, a cron, or a model calling a tool, what lands here is the same thing:
 * a request, and an account of what happened. So it should read the way a chat
 * reads — prose first, the machinery quiet underneath — rather than as a stack
 * of cards that happens to be ordered by time.
 *
 * That is a rendering decision with teeth. A card-per-part view answers "what
 * events occurred"; a conversation answers "what happened, and why" — which is
 * the question anyone reading a thread back actually has, and the only one that
 * survives being read months later as evidence.
 *
 * Defaults cover the builtin parts. An app overrides any of them, and its own
 * plugin parts render through `renderers` as usual.
 */
export interface ThreadViewProps<A extends App<any>> {
  messages: ThreadMessageLike[]
  renderers: PartRenderers<A>
  /** Shown when the thread has nothing in it yet. */
  empty?: ReactNode
}

export interface ThreadMessageLike {
  id: string
  role: ThreadRole
  status: 'streaming' | 'completed' | 'failed'
  parts: MessagePartWire[]
  error?: { code: string; message: string }
}

export function ThreadView<A extends App<any>>({
  messages,
  renderers,
  empty,
}: ThreadViewProps<A>): ReactNode {
  if (messages.length === 0) return <>{empty ?? null}</>

  const spoken = withDefaults(renderers, { showCommand: false })
  const unspoken = withDefaults(renderers, { showCommand: true })

  return (
    <div className="praxem-thread">
      {messages.map((message) => (
        <article key={message.id} className={`praxem-turn praxem-turn-${message.role}`}>
          <div className="praxem-turn-body">
            {message.parts.map((part) => (
              <PartRenderer
                key={part.id}
                part={part}
                // A command is hidden only when the turn also says, in words,
                // what was asked. A programmatic sender — a script, a cron,
                // another service — often sends the command alone, and hiding
                // it there leaves a blank bubble where the request should be.
                renderers={saysWhatItAsked(message) ? spoken : unspoken}
              />
            ))}

            {/* A turn that is still open and has produced nothing yet reads as a
                dropped message otherwise. */}
            {message.status === 'streaming' && message.parts.length === 0 ? (
              <p className="praxem-thinking">Working…</p>
            ) : null}

            {message.error ? <p className="praxem-error">{message.error.message}</p> : null}
          </div>
        </article>
      ))}
    </div>
  )
}

/**
 * Conversational defaults for the parts every Praxem app has.
 *
 * `action` is the interesting one. In a chat surface a tool call is not the
 * content — it is a footnote to the content — so it renders as one quiet line
 * rather than a card competing with the prose. This is also what makes a human
 * click and a model tool call look identical in the transcript, which they are.
 */
/** Whether this turn already reads as a request without its command part. */
function saysWhatItAsked(message: ThreadMessageLike): boolean {
  return message.parts.some(
    (part) =>
      part.name === 'text' &&
      typeof (part.data as { text?: unknown } | undefined)?.text === 'string' &&
      (part.data as { text: string }).text.trim().length > 0,
  )
}

function withDefaults<A extends App<any>>(
  renderers: PartRenderers<A>,
  options: { showCommand: boolean },
): PartRenderers<A> {
  const defaults: {
    [K in keyof BuiltinParts]: ComponentType<BuiltinParts[K]>
  } = {
    text: ({ text }) => <p className="praxem-text">{text}</p>,

    action: ({ actionId, status, error }) => (
      <p className={`praxem-activity praxem-activity-${status}`}>
        <span className="praxem-activity-dot" aria-hidden="true" />
        <span className="praxem-activity-name">{actionId}</span>
        {status === 'failed' ? (
          <span className="praxem-activity-note">{error ?? 'failed'}</span>
        ) : null}
      </p>
    ),

    // The machine-readable half of a request. Hidden when the turn also states
    // the request in words, since rendering both says the same thing twice.
    // Phrased as an ask rather than a report — it sits in the turn where
    // someone asked for the work, not the one accounting for it.
    command: ({ action }) =>
      options.showCommand ? <p className="praxem-asked">Run {action}</p> : null,

    resource: ({ type, id }) => (
      <span className="praxem-ref">
        {type}/{id}
      </span>
    ),
  }

  return { ...defaults, ...renderers }
}
