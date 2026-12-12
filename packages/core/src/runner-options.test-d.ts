import { z } from 'zod'
import { defineRunner, type RunnerOptionsOf } from './jobs'
import { definePlugin } from './plugin'

// Two runners, each with options only its driver understands. Declared once
// by the app; every plugin's `ctx.schedule` is checked against it.
declare module './jobs' {
  interface RunnerOptions {
    background: { attempts?: number }
    durable: { workflowTimeout?: string }
  }
}

definePlugin({
  id: 'runs',
  actions: (action) => {
    const later = action({ input: z.object({ id: z.string() }), execute: () => undefined })

    const plan = action({
      execute: async (_input, ctx) => {
        // Each runner with its own options.
        await ctx.schedule(later, { id: 'a' }, { runner: 'background', attempts: 3 })
        await ctx.schedule(later, { id: 'a' }, { runner: 'durable', workflowTimeout: '1h' })
        // No runner: what every runner accepts.
        await ctx.schedule(later, { id: 'a' }, { delayMs: 1000, key: 'k' })

        // @ts-expect-error BullMQ's option, handed to Temporal
        await ctx.schedule(later, { id: 'a' }, { runner: 'durable', attempts: 3 })

        // @ts-expect-error a runner's own option needs its runner named
        await ctx.schedule(later, { id: 'a' }, { attempts: 3 })

        // @ts-expect-error a runner the app does not declare
        await ctx.schedule(later, { id: 'a' }, { runner: 'nightly' })

        // Taken back from a declared runner, and only from one.
        await ctx.unschedule('k', { runner: 'durable' })
        // @ts-expect-error a runner the app does not declare
        await ctx.unschedule('k', { runner: 'nightly' })
      },
    })

    return { later, plan }
  },
})

// A driver reads its own options, typed, and no one else's.
defineRunner<{ add: (attempts: number | undefined) => string }, RunnerOptionsOf<'background'>>({
  name: 'bullmq',
  start: () => ({ add: () => 'job_1' }),
  enqueue: async (queue, _job, options) => {
    const attempts: number | undefined = options.attempts
    // @ts-expect-error not this driver's option
    void options.workflowTimeout
    return queue.add(attempts)
  },
})
