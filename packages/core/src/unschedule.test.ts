import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineAction } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { inlineRunner, type EnqueueOptions, type Job, type Runner } from './jobs'
import { silentSink } from './logger'
import { createMemoryTransactionalOutbox, parseOutboxRecord, type CancelRecord } from './outbox'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import type { TransactionRunner } from './transaction'

const principal = { orgId: 'acme', userId: 'ana' }

/**
 * A reminder that can be moved: `move` takes back the one queued under its key
 * and queues the new time, as a recurring schedule changing its rule does.
 */
function setup(options: { transactional?: boolean; cancels?: boolean } = {}) {
  const calls: Array<{ op: 'enqueue'; key: string | undefined } | { op: 'cancel'; key: string }> =
    []
  const runner: Runner = {
    async enqueue(_job: Job, enqueue: EnqueueOptions) {
      calls.push({ op: 'enqueue', key: enqueue.key })
      return enqueue.key ?? 'unkeyed'
    },
    ...(options.cancels === false
      ? {}
      : {
          async cancel(key: string) {
            calls.push({ op: 'cancel', key })
          },
        }),
  }

  let failCommit = false
  const plain: TransactionRunner = {
    async run(work) {
      const result = await work(undefined)
      if (failCommit) throw new Error('commit failed')
      return result
    },
  }
  const memory = createMemoryTransactionalOutbox()

  const remind = defineAction({
    input: z.object({ reminderId: z.string() }),
    execute: () => undefined,
  })
  const app = defineApp({
    plugins: [
      definePlugin({
        id: 'reminders',
        actions: {
          remind,
          move: defineAction({
            input: z.object({ reminderId: z.string(), thenThrow: z.boolean().optional() }),
            execute: async ({ reminderId, thenThrow }, ctx) => {
              const key = `remind:${reminderId}`
              await ctx.unschedule(key)
              await ctx.schedule(remind, { reminderId }, { key, delayMs: 60_000 })
              if (thenThrow) throw new Error('the move failed after replacing the reminder')
            },
          }),
          stop: defineAction({
            input: z.object({ reminderId: z.string() }),
            execute: async ({ reminderId }, ctx) => {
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
    runners: { background: runner },
    defaultRunner: 'background',
    log: silentSink,
  })
  return { runtime, calls, failNextCommit: () => void (failCommit = true) }
}

// Bug class: a cancel that escapes its action's rollback, or that reaches the
// runner after the schedule it was meant to make way for, leaving no job or two.
describe('unscheduling', () => {
  it('cancels then schedules in the order the action asked, once it has committed', async () => {
    const { runtime, calls } = setup()

    await runtime.invoke('reminders.move', { reminderId: 'r1' }, { principal })

    expect(calls).toEqual([
      { op: 'cancel', key: 'remind:r1' },
      { op: 'enqueue', key: 'remind:r1' },
    ])
  })

  it('cancels nothing when the action fails, or its commit does', async () => {
    const failing = setup()
    await expect(
      failing.runtime.invoke(
        'reminders.move',
        { reminderId: 'r1', thenThrow: true },
        { principal },
      ),
    ).rejects.toThrow()
    expect(failing.calls).toEqual([])

    const unlucky = setup()
    unlucky.failNextCommit()
    await expect(
      unlucky.runtime.invoke('reminders.stop', { reminderId: 'r1' }, { principal }),
    ).rejects.toThrow()
    expect(unlucky.calls).toEqual([])
  })

  it('records the cancel with the action’s writes, and delivers it before the job that replaces it', async () => {
    const { runtime, calls } = setup({ transactional: true })

    await runtime.invoke('reminders.move', { reminderId: 'r1' }, { principal })
    await runtime.drainProjections()

    expect(calls).toEqual([
      { op: 'cancel', key: 'remind:r1' },
      { op: 'enqueue', key: 'remind:r1' },
    ])
  })

  it('refuses at the call site when the runner cannot take work back', async () => {
    const { runtime, calls } = setup({ cancels: false })

    await expect(
      runtime.invoke('reminders.stop', { reminderId: 'r1' }, { principal }),
    ).rejects.toThrow(/cannot take work back/)
    await expect(runtime.unschedule('remind:r1')).rejects.toThrow(/cannot take work back/)
    expect(calls).toEqual([])
  })

  it('takes a job back from outside an action at once', async () => {
    const { runtime, calls } = setup()

    await runtime.unschedule('remind:r1')

    expect(calls).toEqual([{ op: 'cancel', key: 'remind:r1' }])
  })

  it('reads a cancel record back from storage, and refuses a damaged one', () => {
    const record: CancelRecord = {
      kind: 'cancel',
      id: 'cancel:inv_1:remind:r1',
      runner: 'background',
      key: 'remind:r1',
      invocationId: 'inv_1',
      createdAt: '2026-12-11T00:00:00.000Z',
    }

    expect(parseOutboxRecord(JSON.parse(JSON.stringify(record)))).toEqual(record)
    expect(parseOutboxRecord({ ...record, key: 42 })).toBeUndefined()
  })

  it('keeps a cancelled job from ever running on the inline runner', async () => {
    const runner = inlineRunner()
    const ran: string[] = []
    await runner.consume?.(async (_job, jobId) => void ran.push(jobId))
    const job: Job = { actionId: 'reminders.remind', principal }

    await runner.enqueue(job, { key: 'kept', delayMs: 5 })
    await runner.enqueue(job, { key: 'taken-back', delayMs: 5 })
    await runner.cancel?.('taken-back')
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(ran).toEqual(['kept'])
  })
})
