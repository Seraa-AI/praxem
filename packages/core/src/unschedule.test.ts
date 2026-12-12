import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineAction } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { createMemoryIdempotencyStore } from './idempotency'
import {
  createMemoryTransactionalOutbox,
  inlineRunner,
  isCancelRecord,
  parseOutboxRecord,
  type CancelRecord,
  type EnqueueOptions,
  type Job,
  type Runner,
} from './index'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import type { TransactionRunner } from './transaction'

const principal = { orgId: 'acme', userId: 'ana' }

/**
 * A queue keyed on job ids, as BullMQ is: adding an id it already holds does
 * nothing, and taking one back removes it. It can be down, or refuse one cancel.
 */
function keyedQueue() {
  const queued = new Map<string, Job>()
  const calls: string[] = []
  let down = false
  let refuseNextCancel = false
  let refuseNextEnqueue = false
  const runner: Runner = {
    async enqueue(job: Job, options: EnqueueOptions) {
      if (down) throw new Error('queue down')
      if (refuseNextEnqueue) {
        refuseNextEnqueue = false
        throw new Error('enqueue refused, once')
      }
      const key = options.key ?? 'unkeyed'
      calls.push(`enqueue ${key}`)
      if (!queued.has(key)) queued.set(key, job)
      return key
    },
    async cancel(key: string) {
      if (down) throw new Error('queue down')
      if (refuseNextCancel) {
        refuseNextCancel = false
        throw new Error('cancel refused, once')
      }
      calls.push(`cancel ${key}`)
      queued.delete(key)
    },
  }
  return {
    runner,
    calls,
    queued,
    inputOf: (key: string) => queued.get(key)?.input,
    goDown: () => void (down = true),
    comeUp: () => void (down = false),
    refuseNextCancel: () => void (refuseNextCancel = true),
    refuseNextEnqueue: () => void (refuseNextEnqueue = true),
  }
}

/**
 * A reminder that can be moved: `move` replaces the one queued under its key
 * with the new time, as a recurring schedule changing its rule does.
 */
function setup(options: { transactional?: boolean; runner?: Runner; idempotency?: boolean } = {}) {
  const queue = keyedQueue()
  let failCommit = false
  const plain: TransactionRunner = {
    async run(work) {
      const result = await work(undefined)
      if (failCommit) throw new Error('commit failed')
      return result
    },
  }
  const memory = createMemoryTransactionalOutbox()
  const reminded: string[] = []

  const remind = defineAction({
    input: z.object({ reminderId: z.string(), at: z.string() }),
    execute: ({ at }) => void reminded.push(at),
  })
  const move = defineAction({
    input: z.object({ reminderId: z.string(), at: z.string(), thenThrow: z.boolean().optional() }),
    execute: async ({ reminderId, at, thenThrow }, ctx) => {
      const key = `remind:${reminderId}`
      await ctx.schedule(remind, { reminderId, at }, { key, delayMs: 60_000, replace: true })
      if (thenThrow) throw new Error('the move failed after replacing the reminder')
    },
  })
  const stop = defineAction({
    input: z.object({ reminderId: z.string() }),
    execute: async ({ reminderId }, ctx) => {
      await ctx.unschedule(`remind:${reminderId}`)
    },
  })
  const app = defineApp({
    plugins: [
      definePlugin({
        id: 'reminders',
        actions: {
          remind,
          move,
          stop,
          plan: defineAction({
            input: z.object({ reminderId: z.string(), at: z.string() }),
            execute: async ({ reminderId, at }, ctx) => {
              await ctx.schedule(remind, { reminderId, at }, { key: `remind:${reminderId}` })
            },
          }),
          replaceUnkeyed: defineAction({
            input: z.object({ reminderId: z.string() }),
            execute: async ({ reminderId }, ctx) => {
              await ctx.schedule(remind, { reminderId, at: '10:00' }, { replace: true })
            },
          }),
          planThenMove: defineAction({
            input: z.object({ reminderId: z.string() }),
            execute: async ({ reminderId }, ctx) => {
              // A plain key shaped like the replacement's call id would be.
              const lookalike = `${ctx.execution.idempotencyKey ?? ''}:2`
              await ctx.schedule(remind, { reminderId: 'other', at: '08:00' }, { key: lookalike })
              await ctx.invoke(move, { reminderId, at: '10:00' })
            },
          }),
          moveNested: defineAction({
            input: z.object({ reminderId: z.string() }),
            execute: async ({ reminderId }, ctx) => {
              await ctx.invoke(move, { reminderId, at: '10:00' })
            },
          }),
          planThenStop: defineAction({
            input: z.object({ reminderId: z.string() }),
            execute: async ({ reminderId }, ctx) => {
              const key = `remind:${reminderId}`
              await ctx.schedule(remind, { reminderId, at: '10:00' }, { key })
              await ctx.unschedule(key)
            },
          }),
          moveThenStop: defineAction({
            input: z.object({ reminderId: z.string() }),
            execute: async ({ reminderId }, ctx) => {
              await ctx.invoke(move, { reminderId, at: '10:00' })
              await ctx.invoke(stop, { reminderId })
            },
          }),
          scheduleThenStop: defineAction({
            input: z.object({ reminderId: z.string() }),
            execute: async ({ reminderId }, ctx) => {
              // Not awaited: its input is still being checked when the cancel is asked for.
              void ctx.schedule(
                remind,
                { reminderId, at: '10:00' },
                { key: `remind:${reminderId}` },
              )
              await ctx.unschedule(`remind:${reminderId}`)
            },
          }),
        },
      }),
    ],
  })

  const runtime = createRuntime({
    app,
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    ...(options.transactional
      ? { outbox: memory.outbox, transactions: memory.transactions }
      : { transactions: plain }),
    ...(options.idempotency === false ? {} : { idempotency: createMemoryIdempotencyStore() }),
    runners: { background: options.runner ?? queue.runner },
    defaultRunner: 'background',
    log: silentSink,
  })
  const moveTo = (at: string) =>
    runtime.invoke('reminders.move', { reminderId: 'r1', at }, { principal })
  return {
    runtime,
    queue,
    moveTo,
    reminded,
    outbox: memory.outbox,
    failNextCommit: () => void (failCommit = true),
  }
}

// Bug class: a cancel that escapes its action's rollback, or that reaches the
// queue out of order with the job it makes way for, leaving no job, two, or the old one.
describe('unscheduling', () => {
  it.each([false, true])(
    'replaces a queued job with the one the action armed (transactional: %s)',
    async (transactional) => {
      const { runtime, queue, moveTo } = setup({ transactional })

      await moveTo('09:00')
      await moveTo('10:00')
      await runtime.drainProjections()

      expect(queue.inputOf('remind:r1')).toEqual({ reminderId: 'r1', at: '10:00' })
    },
  )

  it('keeps the last arming when the queue was down through two moves', async () => {
    const { runtime, queue, moveTo } = setup({ transactional: true })

    queue.goDown()
    await moveTo('09:00')
    await moveTo('10:00')
    await runtime.drainProjections()
    queue.comeUp()
    await runtime.drainProjections()

    expect(queue.inputOf('remind:r1')).toEqual({ reminderId: 'r1', at: '10:00' })
  })

  it('holds a job back behind a cancel that failed, so the retried cancel cannot remove it', async () => {
    const { runtime, queue, moveTo } = setup({ transactional: true })
    await moveTo('09:00')
    await runtime.drainProjections()

    queue.refuseNextCancel()
    await moveTo('10:00')
    await runtime.drainProjections()
    await runtime.drainProjections()

    expect(queue.inputOf('remind:r1')).toEqual({ reminderId: 'r1', at: '10:00' })
  })

  it('takes back a job a nested call armed, when a later nested call stops it', async () => {
    const { runtime, queue } = setup({ transactional: true })

    await runtime.invoke('reminders.moveThenStop', { reminderId: 'r1' }, { principal })
    await runtime.drainProjections()

    expect(queue.queued.size).toBe(0)
  })

  it.each([false, true])(
    'orders a schedule by when the action asked, not when its input was checked (transactional: %s)',
    async (transactional) => {
      const { runtime, queue } = setup({ transactional })

      await runtime.invoke('reminders.scheduleThenStop', { reminderId: 'r1' }, { principal })
      await runtime.drainProjections()

      expect(queue.queued.size).toBe(0)
    },
  )

  it('runs a job re-armed under a key that already ran, rather than replaying the first', async () => {
    const { runtime, queue, moveTo, reminded } = setup({ transactional: true })

    await moveTo('09:00')
    await runtime.drainProjections()
    const first = queue.queued.get('remind:r1')
    if (!first) throw new Error('nothing queued')
    await runtime.runJob(first, { jobId: 'remind:r1' })
    queue.queued.delete('remind:r1') // the queue frees the id once the job ran

    await moveTo('10:00')
    await runtime.drainProjections()
    const second = queue.queued.get('remind:r1')
    if (!second) throw new Error('nothing re-armed')
    await runtime.runJob(second, { jobId: 'remind:r1' })
    // A redelivery of the same arming replays rather than running twice.
    await runtime.runJob(second, { jobId: 'remind:r1' })

    expect(reminded).toEqual(['09:00', '10:00'])
  })

  it('cancels nothing when the action fails, or its commit does', async () => {
    const failing = setup()
    await expect(
      failing.runtime.invoke(
        'reminders.move',
        { reminderId: 'r1', at: '10:00', thenThrow: true },
        { principal },
      ),
    ).rejects.toThrow()
    expect(failing.queue.calls).toEqual([])

    const unlucky = setup()
    unlucky.failNextCommit()
    await expect(
      unlucky.runtime.invoke('reminders.stop', { reminderId: 'r1' }, { principal }),
    ).rejects.toThrow()
    expect(unlucky.queue.calls).toEqual([])
  })

  it('refuses at the call site when the runner cannot take work back', async () => {
    const enqueueOnly: Runner = { enqueue: async (_job, options) => options.key ?? 'unkeyed' }
    const { runtime } = setup({ runner: enqueueOnly })

    await expect(
      runtime.invoke('reminders.stop', { reminderId: 'r1' }, { principal }),
    ).rejects.toThrow(/cannot take work back/)
    await expect(runtime.unschedule('remind:r1')).rejects.toThrow(/cannot take work back/)
  })

  it('calls a runner written as a class as itself, its private state intact', async () => {
    class ClassQueue implements Runner {
      readonly #taken: string[] = []
      async enqueue(_job: Job, options: EnqueueOptions) {
        return options.key ?? 'unkeyed'
      }
      async cancel(key: string) {
        this.#taken.push(key)
      }
      taken() {
        return [...this.#taken]
      }
    }
    const runner = new ClassQueue()
    const { runtime } = setup({ runner })

    await runtime.unschedule('remind:a')
    await runtime.invoke('reminders.stop', { reminderId: 'b' }, { principal })

    expect(runner.taken()).toEqual(['remind:a', 'remind:b'])
  })

  it('reads a cancel record back from storage, and refuses a damaged one', () => {
    const record: CancelRecord = {
      kind: 'cancel',
      id: 'cancel:inv_1:1',
      runner: 'background',
      key: 'remind:r1',
      invocationId: 'inv_1',
      createdAt: '2026-12-11T00:00:00.000Z',
    }
    const read = parseOutboxRecord(JSON.parse(JSON.stringify(record)))

    expect(read).toEqual(record)
    expect(read && isCancelRecord(read)).toBe(true)
    expect(parseOutboxRecord({ ...record, key: 42 })).toBeUndefined()
  })

  it('takes back on the inline runner a job that is due, waiting or re-armed', async () => {
    const runner = inlineRunner()
    const job: Job = { actionId: 'reminders.remind', principal }
    const ran: string[] = []

    await runner.enqueue(job, { key: 'kept', delayMs: 1 })
    await runner.enqueue(job, { key: 'waiting', delayMs: 1 })
    // Due before anything consumes it.
    await new Promise((resolve) => setTimeout(resolve, 20))
    await runner.cancel?.('waiting')
    // Re-armed after a cancel, then taken back again.
    await runner.enqueue(job, { key: 're-armed', delayMs: 5 })
    await runner.cancel?.('re-armed')
    await runner.enqueue(job, { key: 're-armed', delayMs: 5 })
    await runner.cancel?.('re-armed')
    await runner.consume?.(async (_job, jobId) => void ran.push(jobId))
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(ran).toEqual(['kept'])
  })

  it('runs one intent once when two requests schedule its key plainly', async () => {
    const { runtime, queue, reminded } = setup({ transactional: true })
    const plan = async (requestKey: string) => {
      await runtime.invoke(
        'reminders.plan',
        { reminderId: 'r1', at: '09:00' },
        { principal, requestKey },
      )
      await runtime.drainProjections()
      const job = queue.queued.get('remind:r1')
      if (!job) throw new Error('nothing queued')
      await runtime.runJob(job, { jobId: 'remind:r1' })
      queue.queued.delete('remind:r1')
    }

    await plan('r1')
    await plan('r2')

    expect(reminded).toEqual(['09:00'])
  })

  it('records the same ids when a request that replaces in a nested call is retried', async () => {
    const { runtime, queue, outbox } = setup({ transactional: true, idempotency: false })
    queue.goDown()
    const moveNested = () =>
      runtime.invoke('reminders.moveNested', { reminderId: 'r1' }, { principal, requestKey: 'r1' })

    await moveNested()
    await moveNested()

    const ids = (await outbox.pending()).map((record) => record.id)
    expect(ids).toHaveLength(2)
    expect(ids.map((id) => id.split(':')[0])).toEqual(['cancel', 'job'])
  })

  it('replaces outside an action too, and runs the replacement after its key ran', async () => {
    const { runtime, queue, reminded } = setup()
    const replace = async (at: string) => {
      await runtime.schedule(
        'reminders.remind',
        { reminderId: 'r1', at },
        { key: 'remind:r1', replace: true },
        { principal },
      )
      const job = queue.queued.get('remind:r1')
      if (!job) throw new Error('nothing queued')
      await runtime.runJob(job, { jobId: 'remind:r1' })
      queue.queued.delete('remind:r1')
    }

    await replace('09:00')
    await replace('10:00')

    expect(reminded).toEqual(['09:00', '10:00'])
  })

  it('refuses a replacement without a key, or on a runner that cannot cancel, at the call', async () => {
    const { runtime } = setup()
    const options = { replace: true }
    await expect(
      runtime.schedule('reminders.remind', { reminderId: 'r1', at: '09:00' }, options, {
        principal,
      }),
    ).rejects.toThrow(/without a key/)
    await expect(
      runtime.invoke('reminders.replaceUnkeyed', { reminderId: 'r1' }, { principal }),
    ).rejects.toThrow(/without a key/)

    const enqueueOnly: Runner = { enqueue: async (_job, options) => options.key ?? 'unkeyed' }
    const noCancel = setup({ runner: enqueueOnly })
    await expect(noCancel.moveTo('09:00')).rejects.toThrow(
      /Cannot schedule "reminders.remind".*cannot take work back/,
    )
  })

  it('queues nothing when a replacement outside an action cannot take back the old job', async () => {
    const { runtime, queue } = setup()
    const replace = (at: string) =>
      runtime.schedule(
        'reminders.remind',
        { reminderId: 'r1', at },
        { key: 'remind:r1', replace: true },
        { principal },
      )
    await replace('09:00')

    queue.refuseNextCancel()
    await expect(replace('10:00')).rejects.toThrow(/cancel refused/)

    expect(queue.inputOf('remind:r1')).toEqual({ reminderId: 'r1', at: '09:00' })
  })

  it('keeps a replacement apart from a plain job whose key looks like its id', async () => {
    const { runtime, queue, outbox } = setup({ transactional: true })
    // Down while recording, so what was recorded is still pending to read.
    queue.goDown()

    await runtime.invoke(
      'reminders.planThenMove',
      { reminderId: 'r1' },
      { principal, requestKey: 'r1' },
    )
    const ids = (await outbox.pending()).map((record) => record.id)
    queue.comeUp()
    await runtime.drainProjections()

    // The plain job, and the replacement's cancel and job: none folded into another.
    expect(ids).toHaveLength(3)
    expect(queue.inputOf('remind:r1')).toEqual({ reminderId: 'r1', at: '10:00' })
  })

  it('hands the runner its options without the replace it acted on', async () => {
    const { runtime, queue, moveTo } = setup({ transactional: true })
    const seen: unknown[] = []
    const enqueue = queue.runner.enqueue
    queue.runner.enqueue = async (job, options) => {
      seen.push(options)
      return enqueue(job, options)
    }

    await moveTo('09:00')
    await runtime.drainProjections()

    expect(seen).toEqual([{ key: 'remind:r1', delayMs: 60_000 }])
  })

  it('without an outbox, drops a replacement whose cancel failed, and nothing else', async () => {
    const dropped = setup()
    await dropped.moveTo('09:00')
    dropped.queue.refuseNextCancel()
    await dropped.moveTo('10:00')
    // The old job stays; queued beside it, the replacement would run too.
    expect(dropped.queue.inputOf('remind:r1')).toEqual({ reminderId: 'r1', at: '09:00' })
    expect(dropped.queue.calls.filter((call) => call.startsWith('enqueue'))).toHaveLength(1)

    // A failed enqueue holds nothing back: the cancel after it still runs.
    const stopped = setup()
    await stopped.moveTo('09:00')
    stopped.queue.refuseNextEnqueue()
    await stopped.runtime.invoke('reminders.planThenStop', { reminderId: 'r1' }, { principal })
    expect(stopped.queue.queued.size).toBe(0)
  })
})
