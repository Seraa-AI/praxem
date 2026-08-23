import type { Cursor, ThreadEvent, ThreadRole } from '@noda/protocol'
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
  title?: string
  createdAt: string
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
  append(threadId: string, event: ThreadEvent): Promise<Cursor>
  /** Replay events after `cursor` — how reconnect recovers missed parts (brief §14). */
  readFrom(
    threadId: string,
    cursor?: Cursor,
  ): Promise<Array<{ cursor: Cursor; event: ThreadEvent }>>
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
 * Noda understands typed parts, not model tokens: `pipe` accepts any async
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
export function nullThreadWriter(): ThreadWriter<PartRecord> {
  let counter = 0
  const nextId = () => `null_${++counter}`
  return {
    active: false,
    async write(part) {
      return part.id ?? nextId()
    },
    async text(_delta, options) {
      return options?.id ?? nextId()
    },
    async pipe(source) {
      // Still drain the source: the work behind it should run either way.
      for await (const _ of source) void _
    },
    partId: nextId,
  }
}
