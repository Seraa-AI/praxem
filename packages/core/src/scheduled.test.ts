import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { inlineRunner } from './jobs'
import type { Runner, ScheduledState } from './jobs'
import { silentSink } from './logger'
import { createMemoryTransactionalOutbox } from './outbox'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'

const principal = { orgId: 'acme', userId: 'ana' }

function gate() {
  let open: () => void = () => {}
  const opened = new Promise<void>((resolve) => (open = resolve))
  return { opened, open }
}

/**
 * A runner that takes every job and never finishes handing it over, so what
 * was recorded stays waiting in the outbox. `holds` is what it says it has.
 */
function stuckRunner(holds: ScheduledState | undefined = undefined): Runner {
  return {
    enqueue: () => new Promise<string>(() => {}),
    cancel: () => new Promise<void>(() => {}),
    state: async () => holds,
  }
}

function setup(runner: Runner, { outbox: withOutbox = false } = {}) {
  const started = gate()
  const release = gate()
  const reports = definePlugin({
    id: 'reports',
    actions: (action) => {
      const build = action({
        input: z.object({ id: z.string() }),
        execute: async () => {
          started.open()
          await release.opened
        },
      })
      return {
        build,
        request: action({
          input: z.object({ id: z.string() }),
          execute: (input, ctx) => ctx.schedule(build, input, { key: `report:${input.id}` }),
        }),
        withdraw: action({
          input: z.object({ id: z.string() }),
          execute: (input, ctx) => ctx.unschedule(`report:${input.id}`),
        }),
      }
    },
  })
  const { outbox, transactions } = createMemoryTransactionalOutbox()
  const runtime = createRuntime({
    app: defineApp({ plugins: [reports] }),
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    runners: { background: runner },
    defaultRunner: 'background',
    log: silentSink,
    ...(withOutbox ? { outbox, transactions } : {}),
  })
  return { runtime, started, release }
}

describe('runtime.scheduled', () => {
  it('follows a job from queued to running to gone', async () => {
    const runner = inlineRunner()
    const { runtime, started, release } = setup(runner)

    expect(await runtime.scheduled('report:r1')).toBeUndefined()

    await runtime.schedule(
      'reports.build',
      { id: 'r1' },
      { key: 'report:r1', delayMs: 10_000 },
      { principal },
    )
    expect(await runtime.scheduled('report:r1')).toBe('queued')
    await runtime.unschedule('report:r1')
    expect(await runtime.scheduled('report:r1')).toBeUndefined()

    await runtime.schedule('reports.build', { id: 'r1' }, { key: 'report:r1' }, { principal })
    const consumer = runner.consume?.((job, jobId) =>
      runtime.runJob(job, { jobId }).then(() => undefined),
    )
    await started.opened
    expect(await runtime.scheduled('report:r1')).toBe('running')

    release.open()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(await runtime.scheduled('report:r1')).toBeUndefined()
    await (await consumer)?.close()
  })

  it('counts a job still in the outbox, committed but not yet dispatched, as queued', async () => {
    // The runner never takes it, so the record stays waiting in the outbox.
    const { runtime } = setup(stuckRunner(), { outbox: true })

    await runtime.invoke('reports.request', { id: 'r2' }, { principal })

    expect(await runtime.scheduled('report:r2')).toBe('queued')
  })

  it('counts a job with a cancel waiting in the outbox as gone', async () => {
    // The runner still says it holds the job; the waiting cancel decides.
    const { runtime } = setup(stuckRunner('queued'), { outbox: true })

    await runtime.invoke('reports.request', { id: 'r3' }, { principal })
    await runtime.invoke('reports.withdraw', { id: 'r3' }, { principal })

    expect(await runtime.scheduled('report:r3')).toBeUndefined()
  })

  it('names a runner that cannot say what it holds', async () => {
    const { runtime } = setup({ enqueue: async (_job, options) => options.key ?? 'unkeyed' })

    await expect(runtime.scheduled('report:r4')).rejects.toThrow(
      /runner "background" cannot say what it holds/,
    )
  })

  it('still reports a running job as running while a cancel for it waits', async () => {
    // A cancel takes back what is queued, never what is running.
    const { runtime } = setup(stuckRunner('running'), { outbox: true })

    await runtime.invoke('reports.request', { id: 'r5' }, { principal })
    await runtime.invoke('reports.withdraw', { id: 'r5' }, { principal })

    expect(await runtime.scheduled('report:r5')).toBe('running')
  })

  it('reads only the records of the runner it asks', async () => {
    const { outbox, transactions } = createMemoryTransactionalOutbox()
    const reports = definePlugin({
      id: 'reports',
      actions: (action) => {
        const build = action({ input: z.object({ id: z.string() }), execute: () => undefined })
        return {
          build,
          // Scheduled on the other runner, under the same key.
          request: action({
            input: z.object({ id: z.string() }),
            execute: (input, ctx) =>
              ctx.schedule(build, input, { key: `report:${input.id}`, runner: 'durable' }),
          }),
        }
      },
    })
    const runtime = createRuntime({
      app: defineApp({ plugins: [reports] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      runners: { background: stuckRunner(), durable: stuckRunner() },
      defaultRunner: 'background',
      outbox,
      transactions,
      log: silentSink,
    })

    await runtime.invoke('reports.request', { id: 'r6' }, { principal })

    expect(await runtime.scheduled('report:r6')).toBeUndefined()
    expect(await runtime.scheduled('report:r6', { runner: 'durable' })).toBe('queued')
  })

  it('keeps a key running while a second run of it still is, on the inline runner', async () => {
    const releases: Array<() => void> = []
    const runner = inlineRunner()
    const slow = definePlugin({
      id: 'slow',
      actions: (action) => ({
        build: action({
          execute: () => new Promise<void>((resolve) => void releases.push(resolve)),
        }),
      }),
    })
    const runtime = createRuntime({
      app: defineApp({ plugins: [slow] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      runners: { background: runner },
      defaultRunner: 'background',
      log: silentSink,
    })
    const consumer = runner.consume?.((job, jobId) =>
      runtime.runJob(job, { jobId }).then(() => undefined),
    )
    const runs = async (count: number) => {
      while (releases.length < count) await new Promise((resolve) => setTimeout(resolve, 1))
    }

    // Enqueued again while running: the inline runner dispatches it again.
    await runtime.schedule('slow.build', undefined, { key: 'twice' }, { principal })
    await runs(1)
    await runtime.schedule('slow.build', undefined, { key: 'twice', replace: true }, { principal })
    await runs(2)

    releases[0]?.()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(await runtime.scheduled('twice')).toBe('running')

    releases[1]?.()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(await runtime.scheduled('twice')).toBeUndefined()
    await (await consumer)?.close()
  })
})
