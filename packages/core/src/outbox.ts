import type { Topic } from '@praxem/protocol'
import type { BackplaneMessage } from './backplane'
import { unrefIfPossible } from './timers'
import type { Backplane } from './backplane'
import type { EnqueueOptions, Job } from './jobs'
import type { TransactionHandle, TransactionRunner } from './transaction'

/**
 * One projection waiting to be delivered.
 *
 * The record exists so that "a client will eventually see this" survives the
 * process that produced it. Publishing straight to the backplane means a failed
 * publish after a successful write leaves canonical state changed and every
 * client unaware — a divergence nothing detects and nothing repairs.
 */
export interface ProjectionRecord {
  /** Absent on records written before jobs shared the outbox. */
  kind?: 'projection'
  id: string
  topic: Topic
  /** A frame for clients, or a control message for processes (re-check sessions). */
  frame: BackplaneMessage
  invocationId: string
  createdAt: string
}

/**
 * A job an action scheduled, waiting to be handed to its runner.
 *
 * Recorded in the same transaction as the action's writes when the outbox can
 * join it, so the job exists if and only if they committed. The dispatcher
 * enqueues it afterwards under `key`, which every runner Praxem documents uses as
 * its job id: enqueueing it twice, after a crash between the enqueue and the
 * mark, queues it once.
 */
export interface JobRecord {
  kind: 'job'
  /**
   * `job:<key>`, so scheduling one intent twice is one record. A replacement's
   * is `job:<request>:replace:<n>`, the call that asked for it, so two
   * replacements of one key stay two records behind their cancels.
   */
  id: string
  /** The runner's name in `defineApp({ runners })`. Records outlive processes. */
  runner: string
  job: Job
  options: EnqueueOptions & { key: string }
  invocationId: string
  createdAt: string
}

/**
 * A job an action took back, waiting to be handed to its runner. Recorded with
 * the action's writes, like a job, so an action that rolls back cancels nothing;
 * delivered in the order it was recorded, a failure holding back what follows
 * it under the same key, so a replacement reaches the queue after the cancel
 * that makes way for it.
 */
export interface CancelRecord {
  kind: 'cancel'
  /**
   * `cancel:<request>:unschedule:<n>`, or `cancel:<request>:replace:<n>`
   * beside the replacement's job. Delivering it twice is harmless; delivering it late, after a job
   * armed behind it under the same key, is not, which is why a pass holds back
   * what follows a failed record.
   */
  id: string
  /** The runner's name in `defineApp({ runners })`. */
  runner: string
  key: string
  invocationId: string
  createdAt: string
}

export type OutboxRecord = ProjectionRecord | JobRecord | CancelRecord

export function isJobRecord(record: OutboxRecord): record is JobRecord {
  return record.kind === 'job'
}

export function isCancelRecord(record: OutboxRecord): record is CancelRecord {
  return record.kind === 'cancel'
}

/** What jobs and cancels are ordered against: one key on one runner. */
export function queueSlot(runner: string, key: string): string {
  return `${runner}\u0000${key}`
}

/**
 * What must happen because an action committed: projections to publish, jobs
 * to enqueue and jobs to take back. Recorded before delivery, so a failure
 * after the commit is retried rather than lost.
 *
 * An outbox that can join the invocation's transaction (`transactional`)
 * makes that intent atomic with the domain write: a rollback takes it with
 * it, and a commit cannot happen without it. One that cannot (memory, Redis)
 * records after the fact, and the guarantees page says what that leaves open.
 */
export interface Outbox {
  /**
   * Record intent. Given `tx`, a transactional outbox writes inside it, so the
   * records commit or roll back with the action's writes.
   */
  append(records: OutboxRecord[], tx?: TransactionHandle): Promise<void>
  /**
   * What is waiting, oldest first. With `projectionsOnly`, only projections: a
   * process without the lease reads past the jobs it may not hand over. An
   * outbox that ignores it still works, but its projections can wait behind
   * a batch of jobs for the holder.
   */
  pending(limit?: number, options?: { projectionsOnly?: boolean }): Promise<OutboxRecord[]>
  markDelivered(ids: string[]): Promise<void>
  /**
   * Take, or renew, the right to hand jobs and cancels to their runners, for
   * `ttlMs`; true while `holder` has it. One holder at a time keeps them in
   * the order they were recorded: two processes delivering the same records
   * could hand over a cancel late, after the job armed behind it. Needed by a
   * transactional outbox more than one process drains; absent where only one
   * process reads (memory), or where jobs never reach the outbox (one that is
   * not transactional).
   */
  lease?(holder: string, ttlMs: number): Promise<boolean>
  /** Give the lease up, so another process need not wait out its TTL. */
  release?(holder: string): Promise<void>
  /** True when `append(records, tx)` really commits with the data. */
  readonly transactional?: boolean
}

/**
 * An outbox record read back from storage, checked rather than trusted. For
 * adapters: what they stored as JSON comes back as `unknown`.
 */
export function parseOutboxRecord(value: unknown): OutboxRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  if (!('id' in value) || typeof value.id !== 'string') return undefined
  if (!('invocationId' in value) || typeof value.invocationId !== 'string') return undefined
  if (!('createdAt' in value) || typeof value.createdAt !== 'string') return undefined
  const kind = 'kind' in value ? value.kind : undefined

  if (kind === 'job') {
    if (!('runner' in value) || typeof value.runner !== 'string') return undefined
    if (!('job' in value) || !isJob(value.job)) return undefined
    if (!('options' in value) || !hasKey(value.options)) return undefined
    return {
      kind: 'job',
      id: value.id,
      runner: value.runner,
      job: value.job,
      options: value.options,
      invocationId: value.invocationId,
      createdAt: value.createdAt,
    }
  }

  if (kind === 'cancel') {
    if (!('runner' in value) || typeof value.runner !== 'string') return undefined
    if (!('key' in value) || typeof value.key !== 'string') return undefined
    return {
      kind: 'cancel',
      id: value.id,
      runner: value.runner,
      key: value.key,
      invocationId: value.invocationId,
      createdAt: value.createdAt,
    }
  }

  if (kind !== undefined && kind !== 'projection') return undefined
  if (!('topic' in value) || typeof value.topic !== 'string') return undefined
  if (!('frame' in value) || !isFrame(value.frame)) return undefined
  return {
    kind: 'projection',
    id: value.id,
    topic: value.topic,
    frame: value.frame,
    invocationId: value.invocationId,
    createdAt: value.createdAt,
  }
}

/**
 * A job read back from a queue, checked rather than trusted. For drivers: what
 * a queue stores comes back as `unknown`, and anyone with access can add to it.
 */
export function isJob(value: unknown): value is Job {
  if (typeof value !== 'object' || value === null) return false
  if (!('actionId' in value) || typeof value.actionId !== 'string') return false
  if (!('principal' in value) || !isPrincipal(value.principal)) return false
  // Each optional field is absent or what it claims: a job runs as its
  // surface, joins its thread, is refused by its plugin version, and its
  // arming joins the request key, so none of them can be taken on trust.
  if ('surface' in value && !absentOr(value.surface, (s) => s === 'ui' || s === 'agent')) {
    return false
  }
  if ('thread' in value && !absentOr(value.thread, isThread)) return false
  if ('trace' in value && !absentOr(value.trace, isTrace)) return false
  if (
    'pluginVersion' in value &&
    !absentOr(value.pluginVersion, (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1)
  ) {
    return false
  }
  return !('arming' in value) || absentOr(value.arming, (a) => typeof a === 'string')
}

function absentOr(value: unknown, check: (value: unknown) => boolean): boolean {
  return value === undefined || check(value)
}

/** Only the fields core reads: an app widens `Principal` with its own. */
function isPrincipal(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'orgId' in value &&
    typeof value.orgId === 'string' &&
    (!('userId' in value) || absentOr(value.userId, (id) => typeof id === 'string'))
  )
}

function isThread(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'threadId' in value &&
    typeof value.threadId === 'string'
  )
}

function isTrace(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  if (!('traceId' in value) || typeof value.traceId !== 'string') return false
  return (
    !('parentInvocationId' in value) ||
    absentOr(value.parentInvocationId, (id) => typeof id === 'string')
  )
}

function hasKey(value: unknown): value is EnqueueOptions & { key: string } {
  return (
    typeof value === 'object' && value !== null && 'key' in value && typeof value.key === 'string'
  )
}

function isFrame(value: unknown): value is BackplaneMessage {
  return typeof value === 'object' && value !== null && 't' in value && typeof value.t === 'string'
}

export function createMemoryOutbox(): Outbox {
  const records = new Map<string, OutboxRecord>()

  return {
    async append(next) {
      for (const record of next) records.set(record.id, record)
    },
    async pending(limit, { projectionsOnly = false } = {}) {
      // Stops at the limit. Copying every record to return the first hundred
      // made each pass cost the whole backlog, and draining it quadratic.
      const found: OutboxRecord[] = []
      for (const record of records.values()) {
        if (limit !== undefined && found.length >= limit) break
        if (projectionsOnly && (isJobRecord(record) || isCancelRecord(record))) continue
        found.push(record)
      }
      return found
    },
    async markDelivered(ids) {
      for (const id of ids) records.delete(id)
    },
  }
}

/** How long the outbox delivery lease lasts without renewal. */
const DELIVERY_LEASE_MS = 30_000

export interface ProjectionWorkerOptions {
  outbox: Outbox
  backplane: Backplane
  /** How many records to take per pass. */
  batchSize?: number
  /**
   * Hand a job record to its runner. Without it a job record stays pending,
   * and is reported, rather than being marked delivered unsent.
   */
  enqueue?: (record: JobRecord) => Promise<unknown>
  /** Hand a cancel record to its runner. Without it a cancel record stays pending, as a job does. */
  cancel?: (record: CancelRecord) => Promise<unknown>
  /**
   * Who this worker is, to the outbox's lease: unique to it, or two workers
   * would both renew one lease. Defaults to a random id.
   */
  holder?: string
  /**
   * How long the lease lasts without renewal. A pass renews it once a third
   * has gone, so a runner call slower than two thirds of it can overlap the
   * next holder's. Defaults to 30 s.
   */
  leaseMs?: number
  /**
   * A pass could not finish. `record` is the record that failed to deliver,
   * or absent when the outbox itself failed — reading what is pending, or
   * marking it delivered.
   */
  onError?: (error: unknown, record?: OutboxRecord) => void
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
 * Drains the outbox: projections into the backplane, jobs and cancels into their runners.
 *
 * Delivery is at least once: a record is marked delivered only after publish
 * resolves, so a crash between the two redelivers it. That is safe because
 * resource projections carry versions and thread events carry cursors — both
 * sides already reject what they have seen.
 */
export function createProjectionWorker(options: ProjectionWorkerOptions): ProjectionWorker {
  const { outbox, backplane, batchSize = 100, leaseMs = DELIVERY_LEASE_MS } = options
  const onError = options.onError ?? ((error) => console.error('[praxem:projection]', error))
  const holder = options.holder ?? `deliverer_${globalThis.crypto.randomUUID()}`
  // The last answer from the lease, and when it was asked, on a clock that
  // never steps back. Trusted for a third of the lease, held or refused.
  let lease: { held: boolean; askedAt: number } | undefined

  const holdLease = async (): Promise<boolean> => {
    if (!outbox.lease) return true
    const now = performance.now()
    if (lease && now - lease.askedAt < leaseMs / 3) return lease.held
    try {
      lease = { held: await outbox.lease(holder, leaseMs), askedAt: now }
    } catch (error) {
      lease = undefined
      onError(error)
      return false
    }
    return lease.held
  }

  let timer: ReturnType<typeof setInterval> | undefined
  let running: Promise<number> | undefined
  let stopped = false

  const pass = async (): Promise<number> => {
    // Jobs and cancels go only from the lease's holder. Any process publishes
    // projections, so one without the lease reads only those, past the jobs.
    let handsOverJobs = outbox.lease ? await holdLease() : true
    let records: OutboxRecord[]
    try {
      records = await outbox.pending(
        batchSize,
        handsOverJobs ? undefined : { projectionsOnly: true },
      )
    } catch (error) {
      // Nothing was read, so nothing is lost; the next pass reads again.
      onError(error)
      return 0
    }

    const delivered: string[] = []
    // A job or cancel that fails holds back what follows it on the same runner
    // and key until the next pass: delivered past it, a job armed to replace
    // another reaches the queue before the cancel that makes way for it.
    const failed = new Set<string>()
    for (const record of records) {
      const slot = isJobRecord(record)
        ? queueSlot(record.runner, record.options.key)
        : isCancelRecord(record)
          ? queueSlot(record.runner, record.key)
          : undefined
      if (slot !== undefined && failed.has(slot)) continue
      // Renewed as the pass goes; refused, it hands over nothing more.
      if (slot !== undefined) {
        handsOverJobs &&= await holdLease()
        if (!handsOverJobs) continue
      }
      try {
        if (isJobRecord(record)) {
          if (!options.enqueue) throw new Error(`No runner can take job ${record.id}`)
          // Under its key, so a second enqueue after a crash before the mark
          // below is the same job, not another.
          await options.enqueue(record)
        } else if (isCancelRecord(record)) {
          if (!options.cancel) throw new Error(`No runner can take cancel ${record.id}`)
          await options.cancel(record)
        } else {
          await backplane.publish(record.topic, record.frame)
        }
        delivered.push(record.id)
      } catch (error) {
        // Leave it pending; the next pass tries again.
        if (slot !== undefined) failed.add(slot)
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
      if (!lease?.held || !outbox.release) return
      lease = undefined
      await outbox.release(holder).catch((error: unknown) => onError(error))
    },
  }
}

/**
 * An outbox and a transaction runner that commit together, in memory.
 *
 * Appends made inside a transaction are held on its handle and applied only
 * if the work succeeds, exactly as a database outbox written in the same
 * transaction as the data would be. For tests, demos, and an in-memory app
 * whose own stores join the same runner.
 */
export function createMemoryTransactionalOutbox(): {
  outbox: Outbox
  transactions: TransactionRunner
} {
  const committed = createMemoryOutbox()
  const staged = new WeakMap<object, OutboxRecord[]>()

  const transactions: TransactionRunner = {
    async run(work) {
      const tx = {}
      staged.set(tx, [])
      const result = await work(tx)
      // Only now, with the work done, does what it recorded exist.
      await committed.append(staged.get(tx) ?? [])
      staged.delete(tx)
      return result
    },
  }

  const outbox: Outbox = {
    transactional: true,
    async append(records, tx) {
      const held = typeof tx === 'object' && tx !== null ? staged.get(tx) : undefined
      if (held) held.push(...records)
      else await committed.append(records)
    },
    pending: (limit, options) => committed.pending(limit, options),
    markDelivered: (ids) => committed.markDelivered(ids),
  }
  return { outbox, transactions }
}
