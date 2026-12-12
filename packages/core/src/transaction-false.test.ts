import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineAction } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { createMemoryIdempotencyStore } from './idempotency'
import type { EnqueueOptions, Job, Runner } from './jobs'
import { silentSink } from './logger'
import { defineEvent, subscribe } from './events'
import { createMemoryOutbox, isJobRecord } from './outbox'
import type { Outbox, OutboxRecord } from './outbox'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import { resourceStore } from './store'
import type { TransactionHandle, TransactionRunner } from './transaction'

const principal = { orgId: 'acme', userId: 'ana' }

interface Run {
  id: string
  status: string
}

/** A promise the test resolves, so an action can be held mid-run and looked at. */
function gate() {
  let open: () => void = () => {}
  const opened = new Promise<void>((resolve) => (open = resolve))
  return { opened, open }
}

/**
 * Transactions that really roll back, data and outbox both: each one stages
 * its outbox records and snapshots the table, and only a returning `work`
 * keeps either. The shape `@praxem/prisma` has, in memory.
 */
function database() {
  const rows = new Map<string, Run>()
  const committed = createMemoryOutbox()
  const staged = new WeakMap<object, OutboxRecord[]>()
  const appends: Array<{ records: OutboxRecord[]; tx: TransactionHandle }> = []
  let open = 0
  /** Makes each outbox write wait, so a later call's failure lands mid-write. */
  let appendDelayMs = 0
  /** Makes outbox writes outside a transaction fail, as a lost connection would. */
  let appendsDown = false

  const transactions: TransactionRunner = {
    async run(work) {
      const tx = {}
      const before = new Map(rows)
      staged.set(tx, [])
      open += 1
      try {
        const result = await work(tx)
        await committed.append(staged.get(tx) ?? [])
        return result
      } catch (error) {
        rows.clear()
        for (const [id, row] of before) rows.set(id, row)
        throw error
      } finally {
        staged.delete(tx)
        open -= 1
      }
    },
  }
  const outbox: Outbox = {
    transactional: true,
    async append(records, tx) {
      if (appendDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, appendDelayMs))
      if (appendsDown && tx === undefined) throw new Error('the outbox is unreachable')
      appends.push({ records, tx })
      const held = typeof tx === 'object' && tx !== null ? staged.get(tx) : undefined
      if (held) held.push(...records)
      else await committed.append(records)
    },
    pending: (limit, options) => committed.pending(limit, options),
    markDelivered: (ids) => committed.markDelivered(ids),
  }
  const table = {
    get: async (id: string) => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    create: async (data: Run) => {
      rows.set(data.id, data)
      return data
    },
    update: async (id: string, patch: Partial<Run>) => {
      const next = { id, status: 'unknown', ...rows.get(id), ...patch }
      rows.set(id, next)
      return next
    },
    delete: async (id: string) => void rows.delete(id),
  }
  return {
    rows,
    outbox,
    transactions,
    table,
    appends,
    openTransactions: () => open,
    slowAppends: (ms: number) => void (appendDelayMs = ms),
    dropAppends: () => void (appendsDown = true),
  }
}

function setup() {
  const db = database()
  const queued: Array<{ job: Job; options: EnqueueOptions }> = []
  const runner: Runner = {
    async enqueue(job, options) {
      queued.push({ job, options })
      return options.key ?? 'unkeyed'
    },
    async cancel() {},
  }
  /** The transaction each store was built with, in the order they were built. */
  const builtWith: Array<TransactionHandle | undefined> = []
  const ran = { start: 0 }
  const held = gate()
  const release = gate()
  const RunSchema = z.object({ id: z.string(), status: z.string() })

  const index = defineAction({ input: z.object({ id: z.string() }), execute: () => undefined })
  const finished = defineEvent({ payload: z.object({ id: z.string() }) })

  const app = defineApp({
    plugins: [
      definePlugin({
        id: 'runs',
        events: { finished },
        on: (plugin) => [subscribe(plugin.events.finished, plugin.actions.index)],
        store:
          () =>
          ({ tx }) => {
            builtWith.push(tx)
            return { runs: resourceStore('run', db.table, { serves: RunSchema }) }
          },
        actions: (action) => {
          const start = action({
            input: z.object({ id: z.string() }),
            execute: async ({ id }, ctx) => {
              ran.start += 1
              return ctx.store.runs.create({ id, status: 'running' })
            },
          })
          const fail = action({
            input: z.object({ id: z.string() }),
            execute: ({ id }, ctx) => ctx.store.runs.update(id, { status: 'failed' }),
          })
          const broken = action({
            input: z.object({ id: z.string() }),
            execute: async ({ id }, ctx) => {
              await ctx.store.runs.create({ id, status: 'half-written' })
              throw new Error('the step broke after writing')
            },
          })
          const transactional = action({
            input: z.object({ id: z.string(), requestKey: z.string().optional() }),
            execute: async ({ id, requestKey }, ctx) => {
              await ctx.invoke(start, { id }, requestKey === undefined ? {} : { requestKey })
            },
          })
          const turnInput = z.object({
            id: z.string(),
            model: z.enum(['answers', 'throws', 'crashes']).default('answers'),
            keyed: z.boolean().default(false),
          })
          return {
            index,
            start,
            fail,
            broken,
            transactional,
            // Holds a transaction, and calls an action that runs without one.
            callsTurnInTransaction: action({
              execute: (_input, ctx) => ctx.invoke('runs.turn', { id: 'x', model: 'answers' }),
            }),
            // The long one: start, wait on a model, then finish or fail.
            turn: action({
              transaction: false,
              input: turnInput,
              execute: async ({ id, model, keyed }, ctx) => {
                const key = keyed ? { requestKey: `${id}:start` } : {}
                await ctx.invoke(start, { id }, key)
                await ctx.schedule(index, { id }, { key: `index:${id}` })
                held.open()
                await release.opened
                if (model === 'crashes') throw new Error('the worker died')
                if (model === 'throws') {
                  await ctx.invoke(fail, { id })
                  throw new Error('the model refused')
                }
                return ctx.store.runs.update(id, { status: 'completed' })
              },
            }),
            // Writes directly, and fails after.
            direct: action({
              transaction: false,
              input: z.object({ id: z.string() }),
              execute: async ({ id }, ctx) => {
                await ctx.store.runs.create({ id, status: 'written' })
                throw new Error('the action failed after its write')
              },
            }),
            // Catches a failed step and carries on, or doesn't.
            recovers: action({
              transaction: false,
              input: z.object({ catches: z.boolean() }),
              execute: async ({ catches }, ctx) => {
                await ctx.invoke(start, { id: 'first' })
                try {
                  await ctx.invoke(broken, { id: 'second' })
                } catch (error) {
                  if (!catches) throw error
                }
                return ctx.tx
              },
            }),
            // Every write through a step: starts a run, then fails it.
            steps: action({
              transaction: false,
              input: z.object({ id: z.string(), thenThrows: z.boolean().default(false) }),
              execute: async ({ id, thenThrows }, ctx) => {
                await ctx.invoke(start, { id })
                await ctx.invoke(fail, { id })
                if (thenThrows) throw new Error('the action failed after its steps')
              },
            }),
            // Commits a write, then fails: a step that runs without a transaction.
            brokenAlone: action({
              transaction: false,
              input: z.object({ id: z.string() }),
              execute: async ({ id }, ctx) => {
                await ctx.store.runs.create({ id, status: 'half-written' })
                throw new Error('the step broke after its write committed')
              },
            }),
            // Calls that step, and catches its failure or doesn't.
            callsBrokenAlone: action({
              transaction: false,
              input: z.object({ catches: z.boolean() }),
              execute: async ({ catches }, ctx) => {
                try {
                  await ctx.invoke('runs.brokenAlone', { id: 'r2' })
                } catch (error) {
                  if (!catches) throw error
                }
              },
            }),
            // Schedules without awaiting, then fails.
            unawaitedThenThrows: action({
              transaction: false,
              execute: (_input, ctx) => {
                // Not awaited: the action must still wait for it before failing.
                void ctx.schedule(index, { id: 'u' }, { key: 'unawaited-failing' })
                throw new Error('the action failed right after scheduling')
              },
            }),
            // Schedules without awaiting, and returns.
            unawaited: action({
              transaction: false,
              execute: (_input, ctx) => {
                void ctx.schedule(index, { id: 'u' }, { key: 'unawaited' })
              },
            }),
            // A schedule that fails to prepare (`id: 1` fails the schema) while
            // an earlier one is still being written, caught by the action.
            catchesBadSchedule: action({
              transaction: false,
              execute: async (_input, ctx) => {
                void ctx.schedule(index, { id: 'a' }, { key: 'a' }).catch(() => undefined)
                return ctx.schedule('runs.index', { id: 1 }, { key: 'b' }).catch(() => 'caught')
              },
            }),
            // Takes back a job and says something happened, then fails.
            announces: action({
              transaction: false,
              execute: async (_input, ctx) => {
                await ctx.unschedule('index:old')
                await ctx.event.emit(finished, { id: 'r1' })
                throw new Error('the action failed after announcing')
              },
            }),
            // Holds a transaction, and calls one that doesn't into a thread.
            callsTurnIntoThread: action({
              execute: (_input, ctx) =>
                ctx.invoke('runs.turn', { id: 'x', model: 'answers' }, { threadId: 'th-refused' }),
            }),
            // Calls the same step under one key with two different inputs.
            reuses: action({
              transaction: false,
              execute: async (_input, ctx) => {
                await ctx.invoke(start, { id: 'a' }, { requestKey: 'run:start' })
                await ctx.invoke(start, { id: 'b' }, { requestKey: 'run:start' })
              },
            }),
          }
        },
      }),
    ],
  })

  const threads = createMemoryThreadStore()
  const backplane = createMemoryBackplane()
  const published: string[] = []
  void backplane.subscribe('resource/run/r1', (frame) => void published.push(frame.t))
  const runtime = createRuntime({
    app,
    backplane,
    threads,
    outbox: db.outbox,
    transactions: db.transactions,
    idempotency: createMemoryIdempotencyStore(),
    runners: { background: runner },
    defaultRunner: 'background',
    log: silentSink,
  })
  const pendingJobs = async () => (await db.outbox.pending()).filter(isJobRecord)
  return { runtime, db, queued, builtWith, ran, held, release, published, pendingJobs, threads }
}

describe('action({ transaction: false })', () => {
  it('commits each step as it goes, so a long run shows its state while it waits', async () => {
    const { runtime, db, held, release, published } = setup()

    const running = runtime.invoke('runs.turn', { id: 'r1' }, { principal })
    await held.opened

    // Mid-run: `start` committed and was delivered, and nothing is held open
    // while the model is awaited.
    expect(db.rows.get('r1')?.status).toBe('running')
    expect(db.openTransactions()).toBe(0)
    await runtime.drainProjections()
    expect(published).toContain('resource.updated')

    release.open()
    await running
    expect(db.rows.get('r1')?.status).toBe('completed')
  })

  it('records a failure without rolling back what committed before it', async () => {
    const { runtime, db, held, release } = setup()

    const running = runtime.invoke('runs.turn', { id: 'r1', model: 'throws' }, { principal })
    await held.opened
    release.open()

    await expect(running).rejects.toThrow()
    // Under one transaction `fail` would roll back with the error it records.
    expect(db.rows.get('r1')?.status).toBe('failed')
  })

  it('persists a schedule at the call, through the outbox, and keeps it when the action fails', async () => {
    const { runtime, db, queued, held, release } = setup()
    const jobKeys = () =>
      db.appends.flatMap(({ records }) =>
        records.filter(isJobRecord).map((record) => record.options.key),
      )

    const running = runtime.invoke('runs.turn', { id: 'r1', model: 'crashes' }, { principal })
    await held.opened

    // Written to the outbox before the action ends: there is no commit to wait for.
    expect(jobKeys()).toEqual(['index:r1'])

    release.open()
    await expect(running).rejects.toThrow()
    await runtime.drainProjections()
    // And delivered, the failure after it notwithstanding.
    expect(queued.map((entry) => entry.options.key)).toEqual(['index:r1'])
  })

  it('lets the action catch a failed step and carry on, its writes rolled back alone', async () => {
    const { runtime, db } = setup()

    const result = await runtime.invoke('runs.recovers', { catches: true }, { principal })

    // The failed step rolled back its own write, and only that.
    expect(db.rows.has('first')).toBe(true)
    expect(db.rows.has('second')).toBe(false)
    // Nothing spans the body.
    expect(result.output).toBeUndefined()
  })

  it('fails when a failed step is not caught, keeping the steps that committed', async () => {
    const { runtime, db } = setup()

    await expect(
      runtime.invoke('runs.recovers', { catches: false }, { principal }),
    ).rejects.toThrow()

    expect(db.rows.has('first')).toBe(true)
    expect(db.rows.has('second')).toBe(false)
  })

  it('gives each step its own transaction, and the body none', async () => {
    const { runtime, builtWith } = setup()

    await runtime.invoke('runs.recovers', { catches: true }, { principal })

    // The body's store is opened without one; each step's with its own.
    const steps = builtWith.filter((tx) => tx !== undefined)
    expect(builtWith).toContain(undefined)
    expect(new Set(steps).size).toBe(steps.length)
    expect(steps.length).toBeGreaterThanOrEqual(2)
  })

  it('commits a direct write alone, with its projection intent in the same transaction', async () => {
    const { runtime, db, published } = setup()

    await expect(runtime.invoke('runs.direct', { id: 'r1' }, { principal })).rejects.toThrow()

    // Committed as it returned: the failure after it does not take it back.
    expect(db.rows.get('r1')?.status).toBe('written')
    // And its projection was written inside the write's transaction, so the
    // two commit together rather than the intent trailing behind.
    const projections = db.appends.filter(({ records }) => records.some((r) => !isJobRecord(r)))
    expect(projections.length).toBeGreaterThan(0)
    expect(projections.every(({ tx }) => tx !== undefined)).toBe(true)
    await runtime.drainProjections()
    expect(published).toContain('resource.updated')
  })

  it('does not run a committed step twice when the action is retried under its key', async () => {
    const { runtime, ran, release } = setup()
    const options = { principal, requestKey: 'turn-r1' }
    const turn = () =>
      runtime.invoke('runs.turn', { id: 'r1', model: 'crashes', keyed: true }, options)
    release.open()

    await expect(turn()).rejects.toThrow()
    // The retry runs the body again; `start`, keyed by the work, returns the
    // outcome it committed instead of creating the run a second time.
    await expect(turn()).rejects.toThrow()

    expect(ran.start).toBe(1)
  })

  it('refuses a step key reused with different input', async () => {
    const { runtime } = setup()

    await expect(runtime.invoke('runs.reuses', undefined, { principal })).rejects.toThrow(
      /Request key "run:start" was already used for a different runs.start call/,
    )
  })

  it('cannot run inside a transaction', async () => {
    const { runtime, db } = setup()

    await expect(
      runtime.invoke('runs.callsTurnInTransaction', undefined, { principal }),
    ).rejects.toThrow(
      /"runs.turn" runs without a transaction \(transaction: false\), so it cannot run inside the one "runs.callsTurnInTransaction" holds/,
    )
    expect(db.rows.has('x')).toBe(false)
  })

  it('refuses a step key on a call that joins its caller’s transaction', async () => {
    const { runtime } = setup()

    await expect(
      runtime.invoke('runs.transactional', { id: 'x', requestKey: 'k' }, { principal }),
    ).rejects.toThrow(/with a requestKey from "runs.transactional"/)
  })
  it('reports the writes its steps committed as its own, once each', async () => {
    const { runtime } = setup()

    const result = await runtime.invoke('runs.steps', { id: 'r1' }, { principal })

    // Both steps wrote `r1`; a client applying this sees the last value only.
    const updates = result.changes.filter(
      (change) => change.kind === 'updated' && change.ref.id === 'r1',
    )
    expect(updates).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ status: 'failed' }) }),
    ])
  })

  it('names what committed in the error when it fails afterwards', async () => {
    const { runtime } = setup()

    const failure = await runtime
      .invoke('runs.steps', { id: 'r1', thenThrows: true }, { principal })
      .then(
        () => undefined,
        (error: unknown) => error,
      )

    // A client with no socket re-reads what stood, though the action failed.
    expect(failure).toMatchObject({
      invalidate: { resources: [{ type: 'run', id: 'r1' }] },
    })
  })

  it('persists what it scheduled without awaiting before it returns', async () => {
    const { runtime, db } = setup()
    // Still writing when the body returns: the outcome must wait for it.
    db.slowAppends(20)

    await runtime.invoke('runs.unawaited', undefined, { principal })

    const keys = db.appends.flatMap(({ records }) =>
      records.filter(isJobRecord).map((record) => record.options.key),
    )
    expect(keys).toEqual(['unawaited'])
  })

  it('does not report a schedule the action caught as unhandled', async () => {
    const { runtime, db } = setup()
    const unhandled: unknown[] = []
    const record = (reason: unknown) => void unhandled.push(reason)
    process.on('unhandledRejection', record)
    db.slowAppends(20)

    try {
      const result = await runtime.invoke('runs.catchesBadSchedule', undefined, { principal })
      await new Promise((resolve) => setTimeout(resolve, 50))

      expect(result.output).toBe('caught')
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', record)
    }
  })

  it('persists an unschedule and an emit at the call, kept when it fails', async () => {
    const { runtime, db } = setup()

    await expect(runtime.invoke('runs.announces', undefined, { principal })).rejects.toThrow()

    const records = db.appends.flatMap(({ records }) => records)
    expect(records.filter((r) => r.kind === 'cancel')).toEqual([
      expect.objectContaining({ key: 'index:old' }),
    ])
    expect(records.filter(isJobRecord).filter((r) => r.job.actionId === 'runs.index')).toHaveLength(
      1,
    )
  })

  it('is refused into a thread before the thread is opened', async () => {
    const { runtime, threads } = setup()

    await expect(
      runtime.invoke('runs.callsTurnIntoThread', undefined, { principal }),
    ).rejects.toThrow(/runs without a transaction/)

    expect(await threads.get('th-refused')).toBeNull()
  })
  it('fails when what it scheduled without awaiting could not be persisted', async () => {
    const { runtime, db } = setup()
    const unhandled: unknown[] = []
    const record = (reason: unknown) => void unhandled.push(reason)
    process.on('unhandledRejection', record)
    db.dropAppends()

    try {
      // Not a success with the job missing behind it, and not a stray
      // rejection that takes the process down.
      await expect(runtime.invoke('runs.unawaited', undefined, { principal })).rejects.toThrow()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', record)
    }
  })

  it('persists what it scheduled without awaiting before it reports a failure', async () => {
    const { runtime, db } = setup()
    db.slowAppends(20)

    await expect(
      runtime.invoke('runs.unawaitedThenThrows', undefined, { principal }),
    ).rejects.toThrow()

    const keys = db.appends.flatMap(({ records }) =>
      records.filter(isJobRecord).map((record) => record.options.key),
    )
    expect(keys).toEqual(['unawaited-failing'])
  })

  it('names what a failed step committed, when the step’s failure is not caught', async () => {
    const { runtime, db } = setup()

    const failure = await runtime
      .invoke('runs.callsBrokenAlone', { catches: false }, { principal })
      .then(
        () => undefined,
        (error: unknown) => error,
      )

    // The step's write stands, so the caller must hear to read it again.
    expect(db.rows.get('r2')?.status).toBe('half-written')
    expect(failure).toMatchObject({
      invalidate: { resources: expect.arrayContaining([{ type: 'run', id: 'r2' }]) },
    })
  })

  it('reports what a failed step committed, when the step’s failure is caught', async () => {
    const { runtime } = setup()

    const result = await runtime.invoke('runs.callsBrokenAlone', { catches: true }, { principal })

    expect(result.changes).toEqual(
      expect.arrayContaining([expect.objectContaining({ ref: { type: 'run', id: 'r2' } })]),
    )
  })
})
