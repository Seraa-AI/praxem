import type { Cursor, ServerFrame, ThreadEvent, Topic } from '@praxem/protocol'
import { cursorAfter } from '@praxem/protocol'
import type { Thread, ThreadStore, TurnLease } from './thread'

/**
 * Distribution for live projections. One process uses the in-memory
 * implementation; multiple processes use a Redis-backed one (brief §14).
 */
/**
 * What a control topic carries: one process asking another to act on a thread
 * it is running. Never sent to a client, and never written to a log.
 */
export type ControlMessage =
  | {
      t: 'thread.cancel'
      threadId: string
      /** Durable generation written before this notification was published. */
      version: number
      reason?: string
    }
  /**
   * Re-check what live sockets may observe — after a role change, a removed
   * membership, a revoked share. Sent to every process, because the sockets
   * affected may be held by any of them. Absent fields match everyone.
   */
  | { t: 'sessions.revalidate'; orgId?: string; userId?: string }

/**
 * The backplane distributes to other processes, and what needs distributing is
 * not only what a client sees. A cancellation has to reach the process holding
 * the turn, which is exactly the same problem as reaching a browser.
 */
export type BackplaneMessage = ServerFrame | ControlMessage

const CONTROL: ReadonlySet<string> = new Set(['thread.cancel', 'sessions.revalidate'])

/**
 * Whether a message is addressed to processes rather than clients. The one
 * place that answers, so a new kind of control message cannot be forwarded to
 * a browser by a check that only knew the old ones.
 */
export function isControlMessage(message: BackplaneMessage): message is ControlMessage {
  return CONTROL.has(message.t)
}

/** The inverse, narrowed: what a session may forward. */
export function isClientBound(message: BackplaneMessage): message is ServerFrame {
  return !CONTROL.has(message.t)
}

export interface Backplane {
  publish(topic: Topic, message: BackplaneMessage): Promise<void>
  subscribe(topic: Topic, handler: (message: BackplaneMessage) => void): Promise<Subscription>
}

export interface Subscription {
  close(): void
}

export function createMemoryBackplane(): Backplane {
  const handlers = new Map<Topic, Set<(message: BackplaneMessage) => void>>()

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
  const cancellations = new Map<string, number>()
  const leases = new Map<string, TurnLease & { until: number }>()
  const fences = new Map<string, number>()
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
    async append(threadId, event, lease) {
      if (lease && !owns(leases.get(threadId), lease)) {
        throw new Error(`Turn lease ${lease.fence} no longer owns thread "${threadId}"`)
      }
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
    async readFrom(threadId, cursor, limit) {
      const log = logs.get(threadId) ?? []
      // The log is in cursor order, so where "after this cursor" starts is a
      // binary search. Filtering the whole log made every page of a replay
      // cost the whole thread.
      let start = 0
      if (cursor) {
        let high = log.length
        while (start < high) {
          const middle = (start + high) >> 1
          const entry = log[middle]
          if (entry && cursorAfter(entry.cursor, cursor)) high = middle
          else start = middle + 1
        }
      }
      return log.slice(start, limit === undefined ? undefined : start + limit)
    },
    async cancellationVersion(threadId) {
      return cancellations.get(threadId) ?? 0
    },
    async requestCancellation(threadId) {
      const version = (cancellations.get(threadId) ?? 0) + 1
      cancellations.set(threadId, version)
      return version
    },

    async acquireTurn(threadId, { holder, leaseMs }) {
      const held = leases.get(threadId)
      // A lapsed lease is taken over rather than waited on: its holder is
      // presumed dead, and the alternative is a thread nobody can ever use
      // again because the process that had it never came back.
      if (held && held.until > Date.now()) {
        if (held.holder !== holder) return undefined
        leases.set(threadId, { ...held, until: Date.now() + leaseMs })
        return { holder: held.holder, fence: held.fence }
      }

      const lease = { holder, fence: (fences.get(threadId) ?? 0) + 1 }
      fences.set(threadId, lease.fence)
      leases.set(threadId, { ...lease, until: Date.now() + leaseMs })
      return lease
    },

    async renewTurn(threadId, lease, leaseMs) {
      const held = leases.get(threadId)
      if (!held || !owns(held, lease) || held.until <= Date.now()) return false

      leases.set(threadId, { ...lease, until: Date.now() + leaseMs })
      return true
    },

    async releaseTurn(threadId, lease) {
      // Only ours. A holder whose lease lapsed and was taken over must not
      // release the lease its successor is now running under.
      if (owns(leases.get(threadId), lease)) leases.delete(threadId)
    },
  }
}

function owns(current: TurnLease | undefined, expected: TurnLease): boolean {
  return current?.holder === expected.holder && current.fence === expected.fence
}
