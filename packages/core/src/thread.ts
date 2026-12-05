import type { Cursor, ThreadEvent, ThreadRole } from '@praxem/protocol'
import type { InferIn } from './schema'
import type { PartRecord, PartWrite } from './part'

/**
 * Threads are the primary AI/client abstraction (brief §6). An invocation is an
 * internal tracing concern; what the product exposes is a thread of messages
 * built incrementally from typed parts.
 */
export interface Thread {
  id: string
  orgId: string
  /**
   * Which declared kind of work this instance is, when it has one.
   *
   * Optional because threads created before any definition existed are still
   * readable, and because a thread with no declaration is a legitimate — if
   * inert — thing: it holds messages and answers none of them.
   */
  definitionId?: string
  title?: string
  createdAt: string
}

/** One turn as it was actually said, deltas already folded in. */
export interface TranscriptMessage {
  messageId: string
  role: 'user' | 'assistant'
  text: string
}

export interface ThreadMessage {
  id: string
  threadId: string
  role: ThreadRole
  createdAt: string
}

/** Durable, ordered event log. Backed by a Redis Stream in the Redis adapter. */
export interface ThreadStore {
  create(thread: Omit<Thread, 'createdAt'>): Promise<Thread>
  get(threadId: string): Promise<Thread | null>
  /** Append one event and return its cursor. */
  append(threadId: string, event: ThreadEvent, lease?: TurnLease): Promise<Cursor>
  /** Replay events after `cursor` — how reconnect recovers missed parts (brief §14). */
  /**
   * Events after `cursor`, oldest first, at most `limit` of them. A store may
   * return fewer — a replay asks again from the last cursor until a page comes
   * back short — so one that ignores `limit` is slower, not wrong.
   */
  readFrom(
    threadId: string,
    cursor?: Cursor,
    limit?: number,
  ): Promise<Array<{ cursor: Cursor; event: ThreadEvent }>>
  /**
   * What a resuming client can be told, without reading the log to find out.
   *
   * Resume needs two facts — is there anything here, and does this cursor still
   * exist — and deriving them by scanning every event costs the whole thread on
   * a path that then reads it again for the suffix. Only the store knows its
   * retention, so only the store can answer cheaply: a Redis implementation
   * answers from the `seq -> stream id` hash in one lookup.
   */
  describeResume(threadId: string, cursor?: Cursor): Promise<ResumeFacts>
  /** Current durable cancellation generation for this thread. */
  cancellationVersion(threadId: string): Promise<number>
  /** Atomically advance and return the durable cancellation generation. */
  requestCancellation(threadId: string): Promise<number>

  /**
   * Take the right to run a turn in this thread, if nobody holds it.
   *
   * A thread is a conversation, so two turns must not run at once — and an
   * in-process queue only orders the turns in *one* process. Two workers have
   * two queues and neither can see the other, which interleaves a transcript
   * nobody said. The lease is what makes the ordering a property of the thread
   * rather than of the process that happens to be serving it.
   *
   * Returns false when somebody else holds it. Expiry is the store's business:
   * a holder that dies must not block the thread forever.
   */
  acquireTurn(threadId: string, options: TurnLeaseOptions): Promise<TurnLease | undefined>
  /**
   * Extend the lease, but only if this holder still has it.
   *
   * False means it lapsed and somebody else may now be running this thread —
   * at which point the holder has to stop, or the double execution the lease
   * exists to prevent happens anyway, with two processes believing they are
   * the one.
   */
  renewTurn(threadId: string, lease: TurnLease, leaseMs: number): Promise<boolean>
  /** Give it up, but only if it is still ours to give. */
  releaseTurn(threadId: string, lease: TurnLease): Promise<void>
}

export interface TurnLeaseOptions {
  /** Identifies this attempt. A new one each acquisition, so it can be fenced. */
  holder: string
  /** How long the lease survives without a heartbeat. */
  leaseMs: number
}

/** Ownership identity plus a monotonically increasing stale-writer fence. */
export interface TurnLease {
  holder: string
  fence: number
}

export interface ResumeFacts {
  hasEvents: boolean
  /** Whether `cursor` is still findable. Meaningless when no cursor was given. */
  cursorFound: boolean
}

/**
 * One typed write into the assistant message being built. Produced by calling a
 * part — `todos.parts.progress({...})` — which is where payload inference and
 * name checking happen.
 */
export type ThreadWrite<Parts extends PartRecord> =
  | { [K in keyof Parts]: PartWrite<InferIn<Parts[K]['schema']>> }[keyof Parts]
  | { type: 'text'; delta: string; id?: string; transient?: boolean }

/**
 * What an action uses to write into the assistant message it is building.
 *
 * Praxem understands typed parts, not model tokens: `pipe` accepts any async
 * iterable, so a Vercel AI SDK stream, a Mastra run or a hand-rolled generator
 * all reach a thread the same way, and none of them appear in this type.
 */
export interface ThreadWriter<Parts extends PartRecord> {
  /** True when this invocation is actually attached to a thread. */
  readonly active: boolean
  /**
   * Write (or replace, when `id` is reused) one part. Returns the part id.
   * The payload is validated against the part's schema before it is persisted
   * or published, so a bad payload never reaches a client (brief §24).
   */
  write(part: ThreadWrite<Parts>): Promise<string>
  /**
   * Append to a text part. Deltas sharing an id concatenate in cursor order,
   * so what travels is the addition rather than the accumulation.
   */
  text(delta: string, options?: { id?: string }): Promise<string>
  /** Drain any source of writes into the thread. */
  pipe(source: AsyncIterable<ThreadWrite<Parts>>): Promise<void>
  /** Reserve a stable part id so later writes replace instead of appending. */
  partId(): string
}

/** Used when an action runs outside a thread — from a job, a test, or a direct call. */
/**
 * The writer an action gets when it runs outside a thread — from a job, a cron,
 * or a direct call. Writes go nowhere, which is what keeps the same action
 * usable in all of those places (brief §3).
 *
 * It reports the first discarded write, because silence here is a trap: the
 * action succeeds, the resource projects, and the narration vanishes. The
 * reference app shipped exactly that bug — a list button called the action
 * directly, so runs completed and left no thread to read afterwards.
 *
 * Once per writer, not per write: a progress loop would otherwise produce a
 * hundred identical lines and teach the developer to ignore them.
 */
export function nullThreadWriter(onDiscard?: (message: string) => void): ThreadWriter<PartRecord> {
  let counter = 0
  let reported = false
  const nextId = () => `null_${++counter}`

  const discarded = (what: string) => {
    if (reported || !onDiscard) return
    reported = true
    onDiscard(
      `Discarded a ${what} written outside a thread. The action ran and its resource changes ` +
        `projected, but nothing was recorded for anyone to read back. Invoke it through a thread ` +
        `if the narration matters.`,
    )
  }

  return {
    active: false,
    async write(part) {
      discarded(`"${part.type}" part`)
      return part.id ?? nextId()
    },
    async text(_delta, options) {
      discarded('text delta')
      return options?.id ?? nextId()
    },
    async pipe(source) {
      // Still drain the source: the work behind it should run either way.
      for await (const _ of source) void _
    },
    partId: nextId,
  }
}
