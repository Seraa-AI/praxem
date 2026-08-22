import type { Cursor, ThreadEvent, ThreadRole } from '@noda/protocol'
import type { InferIn } from './schema'
import type { PartRecord } from './part'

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
  readFrom(threadId: string, cursor?: Cursor): Promise<Array<{ cursor: Cursor; event: ThreadEvent }>>
}

/**
 * What an action uses to write into the assistant message it is building.
 * Part names and payloads are typed from the plugin's `parts` record.
 */
export interface ThreadWriter<Parts extends PartRecord> {
  /** True when this invocation is actually attached to a thread. */
  readonly active: boolean
  text(text: string): Promise<void>
  part<K extends keyof Parts & string>(name: K, data: InferIn<Parts[K]['schema']>): Promise<void>
  /** Update a part already written, by the id returned from `partId`. */
  update<K extends keyof Parts & string>(
    partId: string,
    name: K,
    data: InferIn<Parts[K]['schema']>,
  ): Promise<void>
  /** Reserve a stable part id so progress updates replace instead of appending. */
  partId(): string
}

/** Used when an action runs outside a thread — from a job, a test, or a direct call. */
export function nullThreadWriter(): ThreadWriter<PartRecord> {
  let counter = 0
  return {
    active: false,
    async text() {},
    async part() {},
    async update() {},
    partId: () => `null_${++counter}`,
  }
}
