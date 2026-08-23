'use client'

import type { App, BuiltinParts } from '@noda/core'
import type { MessagePartWire, ThreadRole } from '@noda/protocol'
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

  return (
    <div className="noda-thread">
      {messages.map((message) => (
        <article key={message.id} className={`noda-turn noda-turn-${message.role}`}>
          <div className="noda-turn-body">
            {message.parts.map((part) => (
              <PartRenderer key={part.id} part={part} renderers={withDefaults(renderers)} />
            ))}

            {/* A turn that is still open and has produced nothing yet reads as a
                dropped message otherwise. */}
            {message.status === 'streaming' && message.parts.length === 0 ? (
              <p className="noda-thinking">Working…</p>
            ) : null}

            {message.error ? <p className="noda-error">{message.error.message}</p> : null}
          </div>
        </article>
      ))}
    </div>
  )
}

/**
 * Conversational defaults for the parts every Noda app has.
 *
 * `action` is the interesting one. In a chat surface a tool call is not the
 * content — it is a footnote to the content — so it renders as one quiet line
 * rather than a card competing with the prose. This is also what makes a human
 * click and a model tool call look identical in the transcript, which they are.
 */
function withDefaults<A extends App<any>>(renderers: PartRenderers<A>): PartRenderers<A> {
  const defaults: {
    [K in keyof BuiltinParts]: ComponentType<BuiltinParts[K]>
  } = {
    text: ({ text }) => <p className="noda-text">{text}</p>,

    action: ({ actionId, status, error }) => (
      <p className={`noda-activity noda-activity-${status}`}>
        <span className="noda-activity-dot" aria-hidden="true" />
        <span className="noda-activity-name">{actionId}</span>
        {status === 'failed' ? (
          <span className="noda-activity-note">{error ?? 'failed'}</span>
        ) : null}
      </p>
    ),

    // A command inside a user turn is the machine-readable half of a request
    // whose readable half is the accompanying text. Rendering both would say
    // the same thing twice.
    command: () => null,

    resource: ({ type, id }) => (
      <span className="noda-ref">
        {type}/{id}
      </span>
    ),
  }

  return { ...defaults, ...renderers }
}
