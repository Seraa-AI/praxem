import type { ServerFrame, Topic } from '@noda/protocol'
import type { Backplane } from './backplane'

/**
 * One projection waiting to be delivered.
 *
 * The record exists so that "a client will eventually see this" survives the
 * process that produced it. Publishing straight to the backplane means a failed
 * publish after a successful write leaves canonical state changed and every
 * client unaware — a divergence nothing detects and nothing repairs.
 */
export interface ProjectionRecord {
  id: string
  topic: Topic
  frame: ServerFrame
  invocationId: string
  createdAt: string
}

/**
 * Durable projection intent. In the Redis implementation this is written in the
 * same transaction as the domain mutation; in memory it is merely a queue, and
 * the interface exists so that upgrade changes no caller.
 */
export interface Outbox {
  append(records: ProjectionRecord[]): Promise<void>
  /** Undelivered records, oldest first. */
  pending(limit?: number): Promise<ProjectionRecord[]>
  markDelivered(ids: string[]): Promise<void>
}

export function createMemoryOutbox(): Outbox {
  const records = new Map<string, ProjectionRecord>()

  return {
    async append(next) {
      for (const record of next) records.set(record.id, record)
    },
    async pending(limit) {
      const all = [...records.values()]
      return limit === undefined ? all : all.slice(0, limit)
    },
    async markDelivered(ids) {
      for (const id of ids) records.delete(id)
    },
  }
}

export interface ProjectionWorkerOptions {
  outbox: Outbox
  backplane: Backplane
  /** How many records to take per pass. */
  batchSize?: number
  onError?: (error: unknown, record: ProjectionRecord) => void
}

export interface ProjectionWorker {
  /** Deliver what is pending. Returns how many records were delivered. */
  drain(): Promise<number>
  /** Poll on an interval, for records a crash left behind. */
  start(intervalMs?: number): void
  stop(): void
}

/**
 * Drains the outbox into the backplane.
 *
 * Delivery is at least once: a record is marked delivered only after publish
 * resolves, so a crash between the two redelivers it. That is safe because
 * resource projections carry versions and thread events carry cursors — both
 * sides already reject what they have seen.
 */
export function createProjectionWorker(options: ProjectionWorkerOptions): ProjectionWorker {
  const { outbox, backplane, batchSize = 100 } = options
  const onError = options.onError ?? ((error) => console.error('[noda:projection]', error))

  let timer: ReturnType<typeof setInterval> | undefined
  let draining = false

  const drain = async (): Promise<number> => {
    // One pass at a time: overlapping drains would deliver the same record
    // twice for no benefit, since the second pass sees the same pending set.
    if (draining) return 0
    draining = true

    try {
      const records = await outbox.pending(batchSize)
      const delivered: string[] = []

      for (const record of records) {
        try {
          await backplane.publish(record.topic, record.frame)
          delivered.push(record.id)
        } catch (error) {
          // Leave it pending; the next pass tries again.
          onError(error, record)
        }
      }

      if (delivered.length > 0) await outbox.markDelivered(delivered)
      return delivered.length
    } finally {
      draining = false
    }
  }

  return {
    drain,
    start(intervalMs = 1000) {
      timer ??= setInterval(() => void drain(), intervalMs)
      // Never hold the process open for a poll loop. `setInterval` returns a
      // number under DOM typings and a Timeout under Node, so this is a
      // capability check rather than a platform assumption.
      unrefIfPossible(timer)
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}

function unrefIfPossible(timer: unknown): void {
  if (typeof timer !== 'object' || timer === null || !('unref' in timer)) return
  const unref = timer.unref
  if (typeof unref === 'function') unref.call(timer)
}
