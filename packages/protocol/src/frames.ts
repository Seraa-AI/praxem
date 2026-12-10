import type { Topic } from './topics'

export const PROTOCOL_VERSION = 1

/**
 * The oldest version a server built from this package still accepts. A client
 * outside `[MIN_PROTOCOL_VERSION, PROTOCOL_VERSION]` is closed with
 * `SOCKET_CLOSE.incompatible` at `hello`, rather than found out by its first
 * frame this end cannot read.
 */
export const MIN_PROTOCOL_VERSION = 1

/**
 * Why a server closed a socket, as the close code the client reads.
 *
 * Two of them end the connection for good: retrying them cannot help until
 * something outside the socket changes (the user signs in again, the page
 * reloads newer code). The other two are worth a reconnect.
 */
export const SOCKET_CLOSE = {
  /** Fell behind on unsent frames. Reconnect and resume from cursors. */
  overloaded: 1013,
  /**
   * The session stopped being valid: revoked, or its credential expired.
   * Reconnect, with fresh credentials; `hello` is refused if there are none.
   */
  sessionEnded: 4401,
  /** `hello` was refused: no principal could be resolved. Do not retry. */
  unauthorized: 4403,
  /** The client speaks a protocol version this server does not. Do not retry. */
  incompatible: 4426,
} as const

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

/** A record joining a list, carried with the list change so no read is needed. */
export interface CollectionEntryWire {
  resource: ResourceRefWire
  data: unknown
  version?: ResourceVersion
}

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
  /**
   * The first frame on every socket, and nothing is read before it.
   *
   * `token` is the credential a browser cannot put on a WebSocket upgrade:
   * the server resolves the principal as though it had arrived as
   * `Authorization: Bearer <token>`, so one resolver answers HTTP and the
   * socket alike. An app authenticated by cookies leaves it out.
   */
  | { t: 'hello'; v: number; token?: string }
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
   * `hello` was accepted, and the session is bound to a principal. Nothing a
   * client sends before this is read as anything but a protocol error.
   */
  | { t: 'welcome'; v: number }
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
  /**
   * Some record of this type changed, in the organization whose topic this is.
   *
   * No record and no data: it is for a read that computes something from many
   * records, such as a total, and is told only that it should run again.
   */
  | { t: 'type.changed'; type: string }
  /**
   * Who joined and left this list, with the records that joined.
   *
   * Sent instead of `collection.invalidated` only for a list its store declared
   * mergeable — one whose membership is the same for everyone allowed to watch
   * it, so the entry can travel on the topic without a per-reader read. A
   * client holding the list applies it; one that cannot place an entry (a
   * further page is unread) reads again instead.
   */
  | {
      t: 'collection.changed'
      collection: string
      key?: string
      added?: CollectionEntryWire[]
      removed?: ResourceRefWire[]
    }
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
  /**
   * Whether making the same request again could succeed.
   *
   * Three-valued on purpose. `false` means the request itself is the problem —
   * a malformed input, a key already used for something else — and repeating it
   * will be refused identically, so a queue should stop rather than spend its
   * budget learning that. `true` means nothing about the request was wrong and
   * only the moment was, which is the one case where retrying is the correct
   * response rather than a guess. Absent means the runtime does not know, and
   * the caller's own policy stands — the domain threw, or something broke, and
   * neither says anything about a second attempt.
   *
   * Without this a refusal is just a refusal, and every caller decides by
   * guesswork in both directions: retrying what can never succeed, and giving
   * up on what only needed a moment.
   */
  retryable?: boolean
  /**
   * How long to wait before repeating it, when the refusal has a known expiry.
   *
   * Only ever an upper bound, and only present alongside `retryable: true`. A
   * request key held by a live attempt is the case this exists for: the claim on
   * it is leased, so the refusal cannot outlast the lease without the holder
   * renewing — and if the holder is renewing, the work is happening and waiting
   * again is the right answer rather than a wasted attempt.
   *
   * The distinction from `retryable` alone is what a queue needs. "You may retry"
   * still spends an attempt to discover the answer; "you may retry, not before
   * `n`" lets the caller defer instead of spending one, which is the difference
   * between waiting out a claim and exhausting a budget against it.
   */
  retryAfterMs?: number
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
  /**
   * The peer is not keeping up, and this side stopped buffering for it rather
   * than grow without bound. Nothing was wrong with the request; reconnecting
   * resumes from the last cursor.
   */
  | 'overloaded'
  /** The request body was larger than the server accepts. Sending it again won't help. */
  | 'too_large'
  /** The server isn't ready to serve this yet, such as during startup. Try again shortly. */
  | 'unavailable'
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
    case 'overloaded':
    case 'unavailable':
      return 503
    case 'too_large':
      return 413
    case 'action_failed':
    case 'internal':
      return 500
  }
}

/**
 * Whether repeating a request refused with this code could ever help — the
 * default for a code, before a throw site that knows better overrides it.
 *
 * Kept next to the codes for the same reason `statusForCode` is: a code's
 * meaning includes what a caller should do about it, and the two drifting apart
 * is how a queue ends up retrying a validation failure thirty times.
 */
export function retryableForCode(code: ErrorCode): boolean | undefined {
  switch (code) {
    // Faults in the request or in the caller's standing. The same request will
    // be refused the same way for as long as it stays the same request.
    case 'bad_request':
    case 'unauthorized':
    case 'forbidden':
    case 'not_found':
    case 'validation_failed':
    case 'too_large':
      return false
    // The caller withdrew. Nobody is waiting for a second attempt.
    case 'aborted':
      return false
    // A buffer filled, or startup hasn't finished. Later, the same thing succeeds.
    case 'overloaded':
    case 'unavailable':
      return true
    // Genuinely both: a request key reused for different arguments can never
    // succeed, and a key held by a live attempt succeeds as soon as it is
    // released. Neither answer is safe as a default, so the throw site says.
    case 'conflict':
      return undefined
    // The domain threw, or something the runtime does not understand broke.
    // Either may be transient; nothing here can tell, and pretending otherwise
    // would either strand recoverable work or retry a deterministic bug.
    case 'action_failed':
    case 'internal':
      return undefined
  }
}
