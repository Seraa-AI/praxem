import type { Topic } from './topics'

export const PROTOCOL_VERSION = 1

/** A pointer to a resource, as it travels on the wire. */
export interface ResourceRefWire {
  type: string
  id: string
}

/**
 * Ordered position in a thread's event log.
 *
 * A monotonic sequence token, opaque to everyone but the store that issued it.
 * A store with native ids of its own keeps them internal and maps them to a
 * sequence, because a client cannot be asked to understand a vendor's id
 * format — and comparing one as a string is how a resume silently starts from
 * the wrong place. Order it with `compareCursors`, never with `<` or `<=`.
 */
export type Cursor = string

/**
 * Monotonic per resource identity. Not comparable across resources, and not
 * necessarily a number — an `updatedAt` timestamp orders correctly as a string.
 */
export type ResourceVersion = string | number

/** What a thread is doing right now. */
export interface ThreadStatusWire {
  /** Whether a turn is executing in this thread, anywhere. */
  running: boolean
  /** The assistant message being built, when one is. */
  activeMessageId?: string
  /** Turns accepted and waiting their go. */
  queued: number
}

/** What kind of replay a joining client received. */
export type ResumeMode = 'offset' | 'full-replay' | 'none' | 'expired'

// ---------------------------------------------------------------------------
// Thread events (carried inside thread.event frames)
// ---------------------------------------------------------------------------

export type ThreadRole = 'user' | 'assistant'

export interface MessagePartWire {
  /** Stable id so updates replace rather than append (brief §24). */
  id: string
  /** Part name: a plugin part, or a builtin like `text` / `action`. */
  name: string
  data: unknown
}

export type ThreadEvent =
  | { type: 'message.started'; messageId: string; role: ThreadRole; clientId?: string }
  /** A whole part. Structured parts always arrive this way. */
  | { type: 'message.part'; messageId: string; part: MessagePartWire }
  /**
   * An append to an existing text part.
   *
   * Structured parts keep sending snapshots — a progress bar or an action row
   * is small, and replacing it whole is simpler. Text is the case where the
   * previous state is a prefix of the next one, and re-sending the whole
   * accumulation per token is quadratic: a 4 KB answer costs megabytes and
   * thousands of durable events.
   *
   * Safe because the log is cursor-ordered and the reducer already refuses
   * anything at or before its cursor. Deltas need that guarantee; they do not
   * need a second one.
   */
  | { type: 'message.part.delta'; messageId: string; partId: string; delta: string }
  | { type: 'message.completed'; messageId: string }
  | { type: 'message.failed'; messageId: string; error: WireError }

// ---------------------------------------------------------------------------
// Client -> Server (brief §13)
// ---------------------------------------------------------------------------

export type ClientFrame =
  | { t: 'topic.join'; topic: Topic; cursor?: Cursor }
  | { t: 'topic.leave'; topic: Topic }
  /**
   * `definition` names the kind of work when this send is what creates the
   * thread; it is ignored on a thread that already exists. An app declaring
   * exactly one kind may leave it out.
   */
  | { t: 'thread.send'; threadId: string; message: OutboundMessage; definition?: string }
  | { t: 'thread.stop'; threadId: string }

/**
 * A user turn is a list of typed parts, same as an assistant turn — so "run this
 * Todo" is durable interaction history, not a side channel (brief §15, §16).
 */
export interface OutboundMessage {
  parts: OutboundPart[]
  /**
   * Chosen by the client so it can show the message immediately and recognise
   * its own when the durable one arrives.
   *
   * Without it the client either waits for the round trip — the input clears
   * and nothing appears — or shows a local copy it can never match to the
   * server's, and the message renders twice.
   */
  clientId?: string
}

export type OutboundPart =
  | { type: 'text'; text: string }
  | { type: 'resource'; resource: ResourceRefWire }
  /** An action the user asked for — the thread runtime invokes it. */
  | { type: 'command'; action: string; input?: unknown }

// ---------------------------------------------------------------------------
// Server -> Client (brief §13)
// ---------------------------------------------------------------------------

export type ServerFrame =
  /**
   * A topic is joined. For a thread, `resume` says what kind of replay just
   * happened — the client cannot render honestly without knowing whether it was
   * appended to, rebuilt, or told its position is gone.
   */
  | { t: 'topic.ready'; topic: Topic; cursor?: Cursor; resume?: ResumeMode }
  /**
   * A thread event. `cursor` is absent for transient events: they are streamed
   * but never appended to the log, so there is no position for them to hold and
   * nothing for a reconnecting client to replay.
   */
  | { t: 'thread.event'; threadId: string; cursor?: Cursor; event: ThreadEvent; transient?: true }
  /**
   * What the thread is doing, as the server knows it.
   *
   * Transient by nature: it describes now, not what was said, so it never
   * enters the log. Sent because a client cannot work it out — a thread whose
   * last message is complete looks idle even while the server is mid-turn on a
   * message this client has not been shown yet, and a message queued behind a
   * long turn is indistinguishable from one that was dropped.
   */
  | { t: 'thread.status'; threadId: string; status: ThreadStatusWire }
  | { t: 'resource.updated'; resource: ResourceRefWire; data: unknown; version?: ResourceVersion }
  | { t: 'resource.deleted'; resource: ResourceRefWire; version?: ResourceVersion }
  /**
   * This resource may no longer be what you think — read it again.
   *
   * Distinct from `resource.updated`, which carries the new value, and from
   * `resource.deleted`, which asserts it is gone. This one admits uncertainty:
   * a mutation touched the record and then failed, so whatever a client is
   * holding was formed against a state that may have been rolled back.
   * Guessing which way would be worse than asking.
   */
  | { t: 'resource.invalidated'; resource: ResourceRefWire }
  | { t: 'collection.invalidated'; collection: string; key?: string }
  | { t: 'error'; code: ErrorCode; message: string; topic?: Topic }

export interface WireError {
  code: ErrorCode
  message: string
  /**
   * What the caller should stop trusting.
   *
   * Present when a *mutating* action failed: the client cannot know how far it
   * got, so rather than guessing it re-reads what was touched. A failed read
   * carries nothing, because a read changed nothing.
   */
  invalidate?: {
    resources: ResourceRefWire[]
    collections: string[]
  }
}

export type ErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'validation_failed'
  | 'action_failed'
  | 'conflict'
  | 'aborted'
  | 'internal'

/** HTTP status for an error code — used by the HTTP adapter, kept next to the codes. */
export function statusForCode(code: ErrorCode): number {
  switch (code) {
    case 'bad_request':
      return 400
    case 'unauthorized':
      return 401
    case 'forbidden':
      return 403
    case 'not_found':
      return 404
    case 'validation_failed':
      return 422
    case 'conflict':
      return 409
    case 'aborted':
      return 499
    case 'action_failed':
    case 'internal':
      return 500
  }
}
