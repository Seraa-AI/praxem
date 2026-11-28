import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import type { Principal } from './context'
import { silentSink } from './logger'
import { definePart } from './part'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import { threadContext } from './context'
import type { Job } from './jobs'

const acme: Principal = { orgId: 'acme', userId: 'ana' }
const globex: Principal = { orgId: 'globex', userId: 'dev' }

const parts = { note: definePart({ category: 'content', schema: z.object({ text: z.string() }) }) }

/**
 * Threads that only their own organization may write to, and an action that
 * narrates into whatever thread it runs in. It can also hand work to another
 * thread, or back into its own, by a nested call.
 */
function setup() {
  const threads = createMemoryThreadStore()
  const plugin = definePlugin({
    id: 'work',
    parts,
    actions: (action) => {
      const narrate = action.with(threadContext(parts))({
        input: z.object({ text: z.string() }),
        execute: async ({ text }, ctx) => {
          await ctx.thread.text(text)
        },
      })
      return {
        narrate,
        delegate: action.with(threadContext(parts))({
          input: z.object({ to: z.string() }),
          execute: async ({ to }, ctx) => {
            await ctx.invoke(narrate, { text: 'delegated' }, { threadId: to })
          },
        }),
      }
    },
    threads: (thread) => ({
      room: thread({
        access: {
          read: ({ thread, principal }) => thread.orgId === principal.orgId,
          participate: ({ thread, principal }) => thread.orgId === principal.orgId,
          stop: ({ thread, principal }) => thread.orgId === principal.orgId,
        },
      }),
    }),
  })
  const runtime = createRuntime({
    app: defineApp({ plugins: [plugin] }),
    backplane: createMemoryBackplane(),
    threads,
    log: silentSink,
    turnLeaseMs: 1_000,
    turnWaitMs: 2_000,
  })
  const job = (principal: Principal, threadId: string, text = 'from a job'): Job => ({
    actionId: 'work.narrate',
    input: { text },
    principal,
    thread: { threadId },
  })
  const events = async (threadId: string) => (await threads.readFrom(threadId)).length
  return { runtime, threads, job, events }
}

describe('a job that narrates into a thread', () => {
  it("is refused by another organization's thread, before writing anything", async () => {
    const { runtime, threads, job, events } = setup()
    await threads.create({ id: 't_acme', orgId: 'acme', definitionId: 'work.room' })

    await expect(runtime.runJob(job(globex, 't_acme'), { jobId: 'j1' })).rejects.toThrow(
      /Not allowed/,
    )
    expect(await events('t_acme')).toBe(0)
  })

  it('waits for the turn another holder owns, and writes nothing meanwhile', async () => {
    const { runtime, threads, job, events } = setup()
    await threads.create({ id: 't1', orgId: 'acme', definitionId: 'work.room' })
    const held = await threads.acquireTurn('t1', { holder: 'someone-else', leaseMs: 10_000 })
    if (!held) throw new Error('Could not take the turn')

    const running = runtime.runJob(job(acme, 't1'), { jobId: 'j2' })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(await events('t1')).toBe(0)

    await threads.releaseTurn('t1', held)
    await running
    expect(await events('t1')).toBeGreaterThan(0)
  })

  it('creates the thread it writes into as its own organization, so another cannot read it', async () => {
    const { runtime, threads, job } = setup()
    await runtime.runJob(job(acme, 't_new'), { jobId: 'j3' })

    expect(await threads.get('t_new')).toMatchObject({ orgId: 'acme' })
    expect(await runtime.canObserve(acme, runtime.topics.thread('t_new'))).toBe(true)
    expect(await runtime.canObserve(globex, runtime.topics.thread('t_new'))).toBe(false)
  })
})

describe('a nested call that names a thread', () => {
  it("is refused by another organization's thread", async () => {
    const { runtime, threads, events } = setup()
    await threads.create({ id: 't_acme', orgId: 'acme', definitionId: 'work.room' })
    await expect(
      runtime.invoke('work.delegate', { to: 't_acme' }, { principal: globex }),
    ).rejects.toThrow(/Not allowed/)
    expect(await events('t_acme')).toBe(0)
  })

  it('into the thread its own turn holds, carries that turn instead of waiting on itself', async () => {
    const { runtime, threads, events } = setup()
    await threads.create({ id: 't1', orgId: 'acme', definitionId: 'work.room' })
    const job: Job = {
      actionId: 'work.delegate',
      input: { to: 't1' },
      principal: acme,
      thread: { threadId: 't1' },
    }
    await runtime.runJob(job, { jobId: 'j4' })
    expect(await events('t1')).toBeGreaterThan(0)
  }, 4_000)
})

describe('reading a thread', () => {
  it('refuses a log with no thread record behind it', async () => {
    const { runtime, threads } = setup()
    await threads.append('t_orphan', {
      type: 'message.started',
      messageId: 'm1',
      role: 'assistant',
    })
    expect(await runtime.canObserve(globex, runtime.topics.thread('t_orphan'))).toBe(false)
  })

  it('keeps a thread with no definition to its own organization', async () => {
    const { runtime, threads } = setup()
    await threads.create({ id: 't_plain', orgId: 'acme' })
    expect(await runtime.canObserve(acme, runtime.topics.thread('t_plain'))).toBe(true)
    expect(await runtime.canObserve(globex, runtime.topics.thread('t_plain'))).toBe(false)
  })

  it('admits a join whose first look missed a thread created just after it', async () => {
    const { runtime, threads } = setup()
    await threads.create({ id: 't_race', orgId: 'acme', definitionId: 'work.room' })
    await threads.append('t_race', { type: 'message.started', messageId: 'm1', role: 'user' })
    // The join's first read happened before the send created the thread.
    const get = threads.get.bind(threads)
    let first = true
    threads.get = async (id) => {
      if (first) {
        first = false
        return null
      }
      return get(id)
    }
    expect(await runtime.canObserve(acme, runtime.topics.thread('t_race'))).toBe(true)
  })

  it('still lets a client join a thread before it exists', async () => {
    const { runtime } = setup()
    expect(await runtime.canObserve(globex, runtime.topics.thread('t_not_yet'))).toBe(true)
  })
})
