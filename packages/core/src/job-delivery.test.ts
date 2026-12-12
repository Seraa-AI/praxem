import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineAction } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { createMemoryTransactionalOutbox, isJob, type EnqueueOptions, type Job } from './index'
import type { LogSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { RuntimeError, createRuntime } from './runtime'

const principal = { orgId: 'acme', userId: 'ana' }

// Bug class: a job from a queue trusted for fields nothing checked, so it runs
// as the wrong surface, joins a thread that is not one, or keys its request
// with whatever it carried.
describe('isJob', () => {
  const job = { actionId: 'todos.run', principal }

  it('accepts a job, with any field an app widened its principal by', () => {
    expect(isJob(job)).toBe(true)
    expect(
      isJob({
        ...job,
        principal: { ...principal, roles: ['admin'] },
        surface: 'agent',
        thread: { threadId: 't1' },
        trace: { traceId: 'tr', parentInvocationId: 'inv' },
        pluginVersion: 2,
        arming: 'r1:replace:1',
        input: { anything: true },
      }),
    ).toBe(true)
  })

  it.each([
    ['no action', { principal }],
    ['no organization', { actionId: 'a', principal: { userId: 'u' } }],
    ['a user that is not a string', { ...job, principal: { orgId: 'o', userId: 7 } }],
    ['a surface that is not one', { ...job, surface: 'robot' }],
    ['a thread without an id', { ...job, thread: 'x' }],
    ['a trace without an id', { ...job, trace: {} }],
    ['a plugin version that is not a version', { ...job, pluginVersion: '2' }],
    ['an arming that is not a string', { ...job, arming: {} }],
  ])('refuses %s', (_case, value) => {
    expect(isJob(value)).toBe(false)
  })
})

// Bug class: a job its runner can never take, offered every pass for ever and
// holding back every later job under its key.
describe('a recorded job its runner refuses', () => {
  function setup() {
    const queued: string[] = []
    const errors: string[] = []
    const memory = createMemoryTransactionalOutbox()
    const sink: LogSink = (record) => {
      if (record.level === 'error') errors.push(record.event)
    }
    const run = defineAction({ input: z.object({ refuse: z.boolean() }), execute: () => {} })
    const plan = defineAction({
      input: z.object({ refuse: z.boolean() }),
      execute: async ({ refuse }, ctx) => {
        await ctx.schedule(run, { refuse }, { key: 'nightly' })
      },
    })
    let transient = false
    const runtime = createRuntime({
      app: defineApp({ plugins: [definePlugin({ id: 'jobs', actions: { run, plan } })] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      outbox: memory.outbox,
      transactions: memory.transactions,
      runners: {
        background: {
          async enqueue(job: Job, options: EnqueueOptions) {
            if (transient) throw new Error('queue down')
            const input: unknown = job.input
            if (typeof input === 'object' && input !== null && 'refuse' in input && input.refuse) {
              throw new RuntimeError('bad_request', 'options it can never take', {
                retryable: false,
              })
            }
            queued.push(options.key ?? '')
            return options.key ?? ''
          },
        },
      },
      defaultRunner: 'background',
      log: sink,
    })
    return {
      runtime,
      queued,
      errors,
      outbox: memory.outbox,
      goDown: () => void (transient = true),
    }
  }

  it('is dropped and said, and the next job under its key is delivered', async () => {
    const { runtime, queued, errors, outbox } = setup()

    await runtime.invoke('jobs.plan', { refuse: true }, { principal, requestKey: 'first' })
    await runtime.drainProjections()
    await runtime.invoke('jobs.plan', { refuse: false }, { principal, requestKey: 'second' })
    await runtime.drainProjections()

    expect(errors).toContain('schedule.refused')
    expect(queued).toEqual(['nightly'])
    expect(await outbox.pending()).toEqual([])
  })

  it('is kept for the next pass when the refusal is not terminal', async () => {
    const { runtime, queued, outbox, goDown } = setup()
    goDown()

    await runtime.invoke('jobs.plan', { refuse: false }, { principal })
    await runtime.drainProjections()

    expect(queued).toEqual([])
    expect(await outbox.pending()).toHaveLength(1)
  })
})
