import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineAction } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import type { EnqueueOptions, Job, Runner } from './jobs'
import { silentSink, type LogRecord } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import type { TransactionRunner } from './transaction'

const principal = { orgId: 'acme', userId: 'ana' }

/**
 * An approval that schedules its remediation, as the incident desk does. The
 * transaction can be told to fail at commit, after the action has finished.
 */
function setup(options: { failEnqueue?: boolean } = {}) {
  const queued: Array<{ job: Job; options: EnqueueOptions }> = []
  let unkeyed = 0
  const runner: Runner = {
    async enqueue(job, enqueue) {
      if (options.failEnqueue) throw new Error('queue unavailable')
      queued.push({ job, options: enqueue })
      // Like a real queue: without a key, every job gets an id of its own.
      return enqueue.key ?? `job_${++unkeyed}`
    },
  }

  let failCommit = false
  const transactions: TransactionRunner = {
    async run(work) {
      const result = await work(undefined)
      if (failCommit) throw new Error('commit failed')
      return result
    },
  }

  const remediate = defineAction({
    input: z.object({ approvalId: z.string() }),
    execute: () => undefined,
  })
  const keys: string[] = []
  const app = defineApp({
    plugins: [
      definePlugin({
        id: 'approvals',
        actions: {
          remediate,
          decide: defineAction({
            input: z.object({ approvalId: z.string(), thenThrow: z.boolean().optional() }),
            output: z.object({ jobId: z.string() }),
            execute: async ({ approvalId, thenThrow }, ctx) => {
              const jobId = await ctx.schedule(remediate, { approvalId })
              keys.push(jobId)
              if (thenThrow) throw new Error('the approval failed after scheduling')
              return { jobId }
            },
          }),
          scheduleInvalid: defineAction({
            execute: async (_input, ctx) => {
              await ctx.schedule('approvals.remediate', { approvalId: 42 })
            },
          }),
        },
      }),
    ],
  })

  const logs: LogRecord[] = []
  const runtime = createRuntime({
    app,
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    transactions,
    runners: { background: runner },
    defaultRunner: 'background',
    log: (record) => {
      logs.push(record)
      silentSink(record)
    },
  })
  return { runtime, queued, keys, logs, failNextCommit: () => void (failCommit = true) }
}

describe('scheduling inside an invocation', () => {
  it('queues nothing when the commit fails after the action scheduled', async () => {
    const { runtime, queued, failNextCommit } = setup()
    failNextCommit()

    await expect(
      runtime.invoke('approvals.decide', { approvalId: 'apr_1' }, { principal }),
    ).rejects.toThrow()
    expect(queued).toEqual([])
  })

  it('queues nothing when the action fails after it scheduled', async () => {
    const { runtime, queued } = setup()
    await expect(
      runtime.invoke('approvals.decide', { approvalId: 'apr_1', thenThrow: true }, { principal }),
    ).rejects.toThrow()
    expect(queued).toEqual([])
  })

  it('queues the job once the invocation has committed, under the id it returned', async () => {
    const { runtime, queued } = setup()
    const { output } = await runtime.invoke<{ jobId: string }>(
      'approvals.decide',
      { approvalId: 'apr_1' },
      { principal },
    )
    expect(queued).toHaveLength(1)
    expect(queued[0]?.job).toMatchObject({ actionId: 'approvals.remediate', principal })
    expect(queued[0]?.options.key).toBe(output.jobId)
  })

  it('gives a retried request the same job id, so the queue can drop the duplicate', async () => {
    const { runtime, keys } = setup()
    const call = { principal, requestKey: 'decide-apr_1' }
    await expect(
      runtime.invoke('approvals.decide', { approvalId: 'apr_1', thenThrow: true }, call),
    ).rejects.toThrow()
    await runtime.invoke('approvals.decide', { approvalId: 'apr_1' }, call)
    expect(keys).toHaveLength(2)
    expect(keys[0]).toBe(keys[1])
  })

  it('still refuses invalid input where it is scheduled, not later', async () => {
    const { runtime, queued } = setup()
    await expect(runtime.invoke('approvals.scheduleInvalid', null, { principal })).rejects.toThrow(
      /approvalId/,
    )
    expect(queued).toEqual([])
  })

  it('keeps the committed result when the queue then fails, and says so', async () => {
    const { runtime, logs } = setup({ failEnqueue: true })
    const result = await runtime.invoke('approvals.decide', { approvalId: 'apr_1' }, { principal })
    expect(result.output).toMatchObject({ jobId: expect.any(String) })
    expect(logs.map((record) => record.event)).toContain('schedule.enqueue-failed')
  })

  it('queues at once when scheduled from outside any invocation', async () => {
    const { runtime, queued } = setup()
    await runtime.schedule('approvals.remediate', { approvalId: 'apr_1' }, {}, { principal })
    expect(queued).toHaveLength(1)
  })
})
