import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import type { EnqueueOptions, Job, Runner } from './jobs'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime, JOB_VERSION_RETRY_MS } from './runtime'

const principal = { orgId: 'acme', userId: 'ana' }

/** One deploy of the notes plugin: its version, and what its runs did. */
function deploy(version: number | undefined, ran: string[] = []) {
  const queued: Array<{ job: Job; options: EnqueueOptions }> = []
  const runner: Runner = {
    async enqueue(job, options) {
      queued.push({ job, options })
      return options.key ?? 'unkeyed'
    },
  }
  const app = defineApp({
    plugins: [
      definePlugin({
        id: 'notes',
        ...(version === undefined ? {} : { version }),
        actions: (action) => ({
          run: action({
            input: z.object({ noteId: z.string() }),
            execute: ({ noteId }) => void ran.push(noteId),
          }),
        }),
      }),
    ],
  })
  const runtime = createRuntime({
    app,
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    runners: { background: runner },
    defaultRunner: 'background',
    log: silentSink,
  })
  return { runtime, queued, ran }
}

describe('a job across plugin versions', () => {
  it('records the version of the plugin that scheduled it', async () => {
    const v3 = deploy(3)
    await v3.runtime.schedule('notes.run', { noteId: 'n1' }, {}, { principal })
    const unversioned = deploy(undefined)
    await unversioned.runtime.schedule('notes.run', { noteId: 'n1' }, {}, { principal })

    expect(v3.queued[0]?.job.pluginVersion).toBe(3)
    expect(unversioned.queued[0]?.job.pluginVersion).toBe(1)
  })

  it('is refused, as retryable, by a process older than the work', async () => {
    const v3 = deploy(3)
    await v3.runtime.schedule('notes.run', { noteId: 'n1' }, {}, { principal })
    const job = v3.queued[0]?.job
    if (!job) throw new Error('Nothing was scheduled')

    const rolledBack = deploy(2)
    await expect(rolledBack.runtime.runJob(job, { jobId: 'j1' })).rejects.toMatchObject({
      code: 'conflict',
      retryable: true,
      retryAfterMs: JOB_VERSION_RETRY_MS,
    })
    expect(rolledBack.ran).toEqual([])

    // And taken by one that is not.
    const rolledForward = deploy(4)
    await rolledForward.runtime.runJob(job, { jobId: 'j1' })
    expect(rolledForward.ran).toEqual(['n1'])
  })

  it('runs a job recorded before versions existed as version 1', async () => {
    const v1 = deploy(1)
    await v1.runtime.runJob(
      { actionId: 'notes.run', input: { noteId: 'n1' }, principal },
      { jobId: 'j1' },
    )
    expect(v1.ran).toEqual(['n1'])
  })

  it('refuses a version that is not a whole number from 1', () => {
    expect(() => definePlugin({ id: 'notes', version: 0 })).toThrow(/whole number from 1/)
    expect(() => definePlugin({ id: 'notes', version: 1.5 })).toThrow(/whole number from 1/)
  })
})
