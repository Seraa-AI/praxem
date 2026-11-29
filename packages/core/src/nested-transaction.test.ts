import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineAction } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import type { EnqueueOptions, Job, Runner } from './jobs'
import { silentSink } from './logger'
import { createMemoryTransactionalOutbox, isJobRecord } from './outbox'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import { resourceStore } from './store'
import type { TransactionHandle } from './transaction'

const principal = { orgId: 'acme', userId: 'ana' }

/**
 * A run that answers by creating a document through another plugin's action:
 * Seraa's `submitRunResponse`, which today creates documents inside the run's
 * Prisma transaction. One invocation, one transaction, however many actions.
 */
function setup() {
  const { outbox, transactions } = createMemoryTransactionalOutbox()
  const queued: Array<{ job: Job; options: EnqueueOptions }> = []
  const runner: Runner = {
    async enqueue(job, options) {
      queued.push({ job, options })
      return options.key ?? 'unkeyed'
    },
  }
  /** The transaction each plugin's store was built with, in call order. */
  const seen: Array<{ plugin: string; tx: TransactionHandle | undefined }> = []
  const rows = new Map<string, { id: string }>()
  const table = {
    get: async (id: string) => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    create: async (data: { id: string }) => {
      rows.set(data.id, data)
      return data
    },
    update: async (id: string) => ({ id }),
    delete: async (id: string) => void rows.delete(id),
  }
  const Row = z.object({ id: z.string() })

  const index = defineAction({
    input: z.object({ id: z.string() }),
    execute: () => undefined,
  })
  const app = defineApp({
    plugins: [
      definePlugin({
        id: 'documents',
        store:
          () =>
          ({ tx }) => {
            seen.push({ plugin: 'documents', tx })
            return { documents: resourceStore('document', table, { serves: Row }) }
          },
        actions: (action) => ({
          index,
          create: action({
            input: z.object({ id: z.string(), fail: z.boolean().optional() }),
            execute: async ({ id, fail }, ctx) => {
              await ctx.store.documents.create({ id })
              await ctx.schedule(index, { id }, { key: `index:${id}` })
              if (fail) throw new Error('the document could not be created')
            },
          }),
        }),
      }),
      definePlugin({
        id: 'runs',
        store:
          () =>
          ({ tx }) => {
            seen.push({ plugin: 'runs', tx })
            return {}
          },
        actions: {
          answer: defineAction({
            input: z.object({
              documentFails: z.boolean().optional(),
              swallow: z.boolean().optional(),
              thenFail: z.boolean().optional(),
            }),
            execute: async ({ documentFails, swallow, thenFail }, ctx) => {
              try {
                await ctx.invoke('documents.create', { id: 'doc_1', fail: documentFails })
              } catch (error) {
                if (!swallow) throw error
              }
              if (thenFail) throw new Error('the run could not record its answer')
            },
          }),
        },
      }),
    ],
  })

  const backplane = createMemoryBackplane()
  const published: string[] = []
  void backplane.subscribe('resource/document/doc_1', (frame) => void published.push(frame.t))
  const runtime = createRuntime({
    app,
    backplane,
    threads: createMemoryThreadStore(),
    outbox,
    transactions,
    runners: { background: runner },
    defaultRunner: 'background',
    log: silentSink,
  })
  const answer = (input: { documentFails?: boolean; swallow?: boolean; thenFail?: boolean }) =>
    runtime.invoke('runs.answer', input, { principal })
  const pendingJobs = async () => (await outbox.pending()).filter(isJobRecord)
  return { runtime, answer, queued, seen, published, pendingJobs }
}

describe('a nested call', () => {
  it('runs in its caller’s transaction', async () => {
    const { answer, seen } = setup()
    await answer({})

    const runs = seen.find((entry) => entry.plugin === 'runs')
    const documents = seen.find((entry) => entry.plugin === 'documents')
    expect(runs?.tx).toBeDefined()
    expect(documents?.tx).toBe(runs?.tx)
  })

  it('commits with its caller, and is delivered once, after the commit', async () => {
    const { runtime, answer, queued, published } = setup()
    await answer({})
    await runtime.drainProjections()

    expect(queued.map((entry) => entry.options.key)).toEqual(['index:doc_1'])
    expect(published.filter((t) => t === 'resource.updated')).toHaveLength(1)
  })

  it('rolls back with its caller when the caller fails afterwards', async () => {
    const { runtime, answer, queued, published, pendingJobs } = setup()
    await expect(answer({ thenFail: true })).rejects.toThrow()
    await runtime.drainProjections()

    expect(queued).toEqual([])
    expect(await pendingJobs()).toEqual([])
    expect(published).not.toContain('resource.updated')
  })

  it('fails its caller’s invocation even when the caller catches it', async () => {
    const { runtime, answer, queued, pendingJobs } = setup()
    // The document's partial write cannot be undone alone inside one
    // transaction, so committing the rest would commit it too.
    // Named after the call that failed: an unclassified error's own text is
    // not shown to callers.
    await expect(answer({ documentFails: true, swallow: true })).rejects.toThrow(
      '"documents.create" failed.',
    )
    await runtime.drainProjections()

    expect(queued).toEqual([])
    expect(await pendingJobs()).toEqual([])
  })
})
