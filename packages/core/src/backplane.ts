import type { Cursor, ServerFrame, ThreadEvent, Topic } from '@noda/protocol'
import { cursorAfter } from '@noda/protocol'
import type { Thread, ThreadStore } from './thread'

/**
 * Distribution for live projections. One process uses the in-memory
 * implementation; multiple processes use a Redis-backed one (brief §14).
 */
export interface Backplane {
  publish(topic: Topic, frame: ServerFrame): Promise<void>
  subscribe(topic: Topic, handler: (frame: ServerFrame) => void): Promise<Subscription>
}

export interface Subscription {
  close(): void
}

export function createMemoryBackplane(): Backplane {
  const handlers = new Map<Topic, Set<(frame: ServerFrame) => void>>()

  return {
    async publish(topic, frame) {
      for (const handler of handlers.get(topic) ?? []) handler(frame)
    },
    async subscribe(topic, handler) {
      const set = handlers.get(topic) ?? new Set()
      set.add(handler)
      handlers.set(topic, set)
      return {
        close() {
          set.delete(handler)
          if (set.size === 0) handlers.delete(topic)
        },
      }
    },
  }
}

/**
 * In-memory thread log. Cursors are monotonic decimal strings, which the Redis
 * implementation replaces with Stream ids without changing callers.
 */
export function createMemoryThreadStore(): ThreadStore {
  const threads = new Map<string, Thread>()
  const logs = new Map<string, Array<{ cursor: Cursor; event: ThreadEvent }>>()
  let sequence = 0

  return {
    async create(thread) {
      const created: Thread = { ...thread, createdAt: new Date().toISOString() }
      threads.set(created.id, created)
      logs.set(created.id, [])
      return created
    },
    async get(threadId) {
      return threads.get(threadId) ?? null
    },
    async append(threadId, event) {
      const log = logs.get(threadId) ?? []
      const cursor = String(++sequence).padStart(12, '0')
      log.push({ cursor, event })
      logs.set(threadId, log)
      return cursor
    },
    async describeResume(threadId, cursor) {
      const log = logs.get(threadId) ?? []
      return {
        hasEvents: log.length > 0,
        cursorFound: cursor === undefined || log.some((entry) => entry.cursor === cursor),
      }
    },
    async readFrom(threadId, cursor) {
      const log = logs.get(threadId) ?? []
      return cursor ? log.filter((entry) => cursorAfter(entry.cursor, cursor)) : [...log]
    },
  }
}
