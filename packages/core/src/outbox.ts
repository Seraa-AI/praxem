import type { ServerFrame, Topic } from '@noda/protocol'
import { unrefIfPossible } from './timers'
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
 * Durable projection intent: what to publish, recorded before it is delivered,
 * so a publish that fails is retried rather than lost.
 *
 * Not atomic with the domain write. `append` takes no transaction handle, so
 * a Redis outbox and a Postgres store commit separately — see the guarantee
 * table on `TransactionRunner`. In memory it is a queue that lives as long as
 * the process.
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
      // Stops at the limit. Copying every record to return the first hundred
      // made each pass cost the whole backlog, and draining it quadratic.
      const found: ProjectionRecord[] = []
      for (const record of records.values()) {
        if (limit !== undefined && found.length >= limit) break
        found.push(record)
      }
      return found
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
  /**
   * A pass could not finish. `record` is the projection that failed to
   * publish, or absent when the outbox itself failed — reading what is
   * pending, or marking it delivered.
   */
  onError?: (error: unknown, record?: ProjectionRecord) => void
}

export interface ProjectionWorker {
  /** Deliver what is pending. Returns how many records were delivered. */
  drain(): Promise<number>
  /** Poll on an interval, for records a crash left behind. */
  start(intervalMs?: number): void
  /**
   * Stop polling and wait for a pass already running, so whatever the worker
   * reads and writes can be closed after this resolves. No pass starts after.
   */
  stop(): Promise<void>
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
  let running: Promise<number> | undefined
  let stopped = false

  const pass = async (): Promise<number> => {
    let records: ProjectionRecord[]
    try {
      records = await outbox.pending(batchSize)
    } catch (error) {
      // Nothing was read, so nothing is lost; the next pass reads again.
      onError(error)
      return 0
    }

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

    if (delivered.length === 0) return 0
    try {
      await outbox.markDelivered(delivered)
    } catch (error) {
      // Published but not marked, so the next pass publishes them again —
      // which delivery being at least once already allows for.
      onError(error)
      return 0
    }
    return delivered.length
  }

  // A drain asked for while one runs is not dropped: the running pass may
  // already have read the outbox before the new records were appended, and
  // leaving them for the poll timer put up to a second — and a batch's worth
  // of records per second — between a commit and its delivery under load.
  let again = false

  const loop = async (): Promise<number> => {
    let total = 0
    for (;;) {
      again = false
      const delivered = await pass()
      total += delivered
      // A full batch means more may be waiting behind it.
      if (delivered >= batchSize) again = true
      if (!again || stopped) return total
      // Let everything else run before the next pass. Over a backplane that
      // never awaits real I/O — the in-memory one — each pass resolves in
      // microtasks alone, and back-to-back passes held the event loop for
      // seconds while a burst fanned out: no timer, no socket read, no other
      // request in all that time.
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }

  // Never rejects. Both callers fire it without waiting — an invocation's
  // commit and the poll timer — so a failure escaping here was an unhandled
  // rejection, which a Redis blip at the wrong moment turned into a crash.
  const drain = (): Promise<number> => {
    if (stopped) return Promise.resolve(0)
    // One pass at a time — overlapping passes would deliver the same record
    // twice — but the running one is told to go round once more.
    if (running) {
      again = true
      return running
    }
    const current = loop().finally(() => {
      if (running === current) running = undefined
    })
    running = current
    return current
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
    async stop() {
      stopped = true
      if (timer) clearInterval(timer)
      timer = undefined
      await running
    },
  }
}
