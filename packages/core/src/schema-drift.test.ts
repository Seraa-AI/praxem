import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineAction } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import type { Job } from './jobs'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime, isTerminal } from './runtime'

/**
 * Nothing versions a queued payload yet. What must hold instead is that a job
 * accepted under one schema and run under an incompatible one fails loudly and
 * terminally — never runs on a payload its action no longer accepts, and is
 * never retried as if a second attempt could go differently.
 */
describe('a job queued before a breaking schema change', () => {
  it('fails validation, terminally, without running', async () => {
    let ran = 0
    // The deployed version now requires a priority the queued job never had.
    const app = defineApp({
      plugins: [
        definePlugin({
          id: 'todos',
          actions: {
            create: defineAction({
              input: z.object({ title: z.string(), priority: z.number() }),
              execute: () => {
                ran++
                return true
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
      log: silentSink,
    })
    // Enqueued under the previous version, when `{ title }` was the whole input.
    const job: Job = {
      actionId: 'todos.create',
      input: { title: 'written yesterday' },
      principal: { orgId: 'org_1', userId: 'u1' },
    }

    const failure = await runtime.runJob(job, { jobId: 'job_1' }).catch((error: unknown) => error)

    expect(failure).toMatchObject({ code: 'validation_failed' })
    expect(isTerminal(failure)).toBe(true)
    expect(ran).toBe(0)
  })
})
