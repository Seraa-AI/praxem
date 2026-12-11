import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineAction } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import type { EnqueueOptions, Job, Runner } from './jobs'
import { silentSink } from './logger'
import { createMemoryTransactionalOutbox, isJobRecord, type Outbox } from './outbox'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import { resourceStore } from './store'
import type { TransactionRunner } from './transaction'

const principal = { orgId: 'acme', userId: 'ana' }

/**
 * An approval that schedules its remediation, on an outbox that commits with
 * the data. Each crash point in the outbox's design gets a lever here: the
 * commit can fail, the queue can fail, and a second runtime can stand in for
 * the process that takes over after a crash.
 */
function setup() {
  const { outbox, transactions: inner } = createMemoryTransactionalOutbox()
  let failCommit = false
  // A database whose commit fails after the work ran: inside the
  // transaction, so what it staged is discarded with it.
  const transactions: TransactionRunner = {
    run: (work) =>
      inner.run(async (tx) => {
        const result = await work(tx)
        if (failCommit) throw new Error('commit failed')
        return result
      }),
  }

  const queued: Array<{ job: Job; options: EnqueueOptions }> = []
  let queueDown = false
  const runner: Runner = {
    async enqueue(job, options) {
      if (queueDown) throw new Error('queue unavailable')
      queued.push({ job, options })
      return options.key ?? 'unkeyed'
    },
  }

  const remediate = defineAction({
    input: z.object({ approvalId: z.string() }),
    execute: () => undefined,
  })
  const app = defineApp({
    plugins: [
      definePlugin({
        id: 'approvals',
        actions: {
          remediate,
          decide: defineAction({
            input: z.object({ approvalId: z.string() }),
            execute: async ({ approvalId }, ctx) => {
              await ctx.schedule(remediate, { approvalId }, { key: `remediate:${approvalId}` })
            },
          }),
        },
      }),
    ],
  })

  /** A process: its own runtime over the same database and queue. */
  const process = (shared: Outbox = outbox) =>
    createRuntime({
      app,
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      outbox: shared,
      transactions,
      runners: { background: runner },
      defaultRunner: 'background',
      log: silentSink,
    })

  const decide = (runtime: ReturnType<typeof process>) =>
    runtime.invoke('approvals.decide', { approvalId: 'apr_1' }, { principal })
  const pendingJobs = async () => (await outbox.pending()).filter(isJobRecord)

  return {
    outbox,
    process,
    decide,
    queued,
    pendingJobs,
    failNextCommit: () => void (failCommit = true),
    setQueueDown: (down: boolean) => void (queueDown = down),
  }
}

describe('a job scheduled on a transactional outbox', () => {
  it('does not exist when the commit fails', async () => {
    const { process, decide, queued, pendingJobs, failNextCommit } = setup()
    const runtime = process()
    failNextCommit()

    await expect(decide(runtime)).rejects.toThrow()
    await runtime.drainProjections()
    expect(await pendingJobs()).toEqual([])
    expect(queued).toEqual([])
  })

  it('is recorded with the commit, and handed to its runner under its key', async () => {
    const { process, decide, queued, pendingJobs } = setup()
    const runtime = process()
    await decide(runtime)
    await runtime.drainProjections()

    expect(queued).toHaveLength(1)
    expect(queued[0]?.options.key).toBe('remediate:apr_1')
    expect(await pendingJobs()).toEqual([])
  })

  it('survives a crash between the commit and the enqueue: another process sends it', async () => {
    const { process, decide, queued, pendingJobs, setQueueDown } = setup()
    // The queue is down, as it would be for a process that died here.
    setQueueDown(true)
    await decide(process())
    expect(queued).toEqual([])
    expect(await pendingJobs()).toHaveLength(1)

    // Another process, after the queue came back, finds it in the database.
    setQueueDown(false)
    await process().drainProjections()
    expect(queued.map((entry) => entry.options.key)).toEqual(['remediate:apr_1'])
    expect(await pendingJobs()).toEqual([])
  })

  it('is sent again under the same key after a crash between the enqueue and the mark', async () => {
    const { outbox, process, decide, queued } = setup()
    // Marking fails once: the job was enqueued, and the record still says pending.
    let failMark = true
    const forgetful: Outbox = {
      ...outbox,
      transactional: true,
      append: (records, tx) => outbox.append(records, tx),
      pending: (limit) => outbox.pending(limit),
      markDelivered: async (ids) => {
        if (failMark) {
          failMark = false
          throw new Error('crashed before marking')
        }
        await outbox.markDelivered(ids)
      },
    }
    const runtime = process(forgetful)
    await decide(runtime)
    await runtime.drainProjections()
    await runtime.drainProjections()

    // Enqueued twice, under one key: the runner's job id makes it one job.
    expect(queued.map((entry) => entry.options.key)).toEqual(['remediate:apr_1', 'remediate:apr_1'])
  })

  it('records a retried request once, and two requests for one key as two armings', async () => {
    const { process, pendingJobs, setQueueDown, queued } = setup()
    setQueueDown(true)
    const runtime = process()
    const decideAs = (requestKey: string) =>
      runtime.invoke('approvals.decide', { approvalId: 'apr_1' }, { principal, requestKey })

    await decideAs('r1')
    await decideAs('r1')
    expect(await pendingJobs()).toHaveLength(1)

    // Another request is another arming, recorded apart: an outbox that folded
    // it into the first by key would lose a replacement armed behind a cancel.
    await decideAs('r2')
    const pending = await pendingJobs()
    expect(pending).toHaveLength(2)
    expect(new Set(pending.map((record) => record.id)).size).toBe(2)

    // Both go to the runner under the one key, which queues the intent once.
    setQueueDown(false)
    await runtime.drainProjections()
    expect(queued.map((entry) => entry.options.key)).toEqual(['remediate:apr_1', 'remediate:apr_1'])
  })
})

describe('a projection on a transactional outbox', () => {
  it('commits with the write it describes, and not without it', async () => {
    const { outbox, transactions: inner } = createMemoryTransactionalOutbox()
    let failCommit = false
    const transactions: TransactionRunner = {
      run: (work) =>
        inner.run(async (tx) => {
          const result = await work(tx)
          if (failCommit) throw new Error('commit failed')
          return result
        }),
    }
    const rows = new Map<string, { id: string; title: string }>()
    const notes = definePlugin({
      id: 'notes',
      store: () => () => ({
        notes: resourceStore(
          'note',
          {
            get: async (id: string) => rows.get(id) ?? null,
            list: async () => [...rows.values()],
            create: async ({ title }: { title: string }) => {
              const note = { id: `n${rows.size + 1}`, title }
              rows.set(note.id, note)
              return note
            },
            update: async () => {
              throw new Error('unused')
            },
            delete: async () => {},
          },
          { serves: z.object({ id: z.string(), title: z.string() }) },
        ),
      }),
      actions: (action) => ({
        create: action({
          input: z.object({ title: z.string() }),
          execute: (input, ctx) => ctx.store.notes.create(input),
        }),
      }),
    })
    // What reaches clients is the observable: the outbox drains itself.
    const backplane = createMemoryBackplane()
    const published: string[] = []
    const recording = {
      ...backplane,
      publish: async (...args: Parameters<typeof backplane.publish>) => {
        published.push(`${args[0]} ${'t' in args[1] ? String(args[1].t) : ''}`)
        return backplane.publish(...args)
      },
    }
    const runtime = createRuntime({
      app: defineApp({ plugins: [notes] }),
      backplane: recording,
      threads: createMemoryThreadStore(),
      outbox,
      transactions,
      log: silentSink,
    })

    failCommit = true
    await expect(runtime.invoke('notes.create', { title: 'x' }, { principal })).rejects.toThrow()
    await runtime.drainProjections()
    // The rolled-back write told nobody what it wrote. The repair the guarantees
    // page promises a failed mutation (an invalidation) may go out.
    expect(published.filter((entry) => entry.endsWith('resource.updated'))).toEqual([])

    failCommit = false
    await runtime.invoke('notes.create', { title: 'y' }, { principal })
    await runtime.drainProjections()
    expect(published.filter((entry) => entry.endsWith('resource.updated'))).not.toEqual([])
  })
})
