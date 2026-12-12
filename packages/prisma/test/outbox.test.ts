import { readFileSync } from 'node:fs'
import { PrismaPg } from '@prisma/adapter-pg'
import {
  createMemoryBackplane,
  createMemoryThreadStore,
  createRuntime,
  defineAction,
  defineApp,
  definePlugin,
  isJobRecord,
  resourceStore,
  silentSink,
  type EnqueueOptions,
  type Job,
  type OutboxRecord,
  type Runner,
  type TransactionRunner,
} from '@praxem/core'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { PRAXEM_OUTBOX_MODEL, prismaOutbox, prismaTransactions } from '../src/index'
import { Prisma, PrismaClient } from './generated/client'
import { TEST_DATABASE_URL } from './prisma.config'

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: TEST_DATABASE_URL }) })
afterAll(() => prisma.$disconnect())
beforeEach(async () => {
  await prisma.praxemOutbox.deleteMany()
  await prisma.praxemOutboxLease.deleteMany()
  await prisma.approval.deleteMany()
})

const principal = { orgId: 'acme', userId: 'ana' }

/** The store sees the invocation's transaction as `tx`; a guard, not a cast. */
function isTransaction(handle: unknown): handle is Prisma.TransactionClient {
  return typeof handle === 'object' && handle !== null && '$executeRaw' in handle
}

/**
 * An approval that is written to Postgres and schedules its remediation, in
 * one transaction. `thenFail` throws after both, so the transaction rolls back.
 */
function setup() {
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
  const ApprovalSchema = z.object({ id: z.string(), status: z.string() })
  const app = defineApp({
    plugins: [
      definePlugin({
        id: 'approvals',
        // As the Prisma docs page shows: the store writes through the
        // invocation's transaction when there is one.
        store:
          () =>
          ({ tx }) => {
            const db = isTransaction(tx) ? tx : prisma
            return {
              approvals: resourceStore(
                'approval',
                {
                  get: (id: string) => db.approval.findUnique({ where: { id } }),
                  list: () => db.approval.findMany(),
                  create: (data: { id: string }) =>
                    db.approval.create({ data: { id: data.id, status: 'approved' } }),
                  update: (id: string, patch: { status: string }) =>
                    db.approval.update({ where: { id }, data: patch }),
                  delete: async (id: string) => {
                    await db.approval.delete({ where: { id } })
                  },
                },
                { serves: ApprovalSchema },
              ),
            }
          },
        actions: (action) => ({
          remediate,
          approve: action({
            input: z.object({ id: z.string(), thenFail: z.boolean().optional() }),
            execute: async ({ id, thenFail }, ctx) => {
              await ctx.store.approvals.create({ id })
              await ctx.schedule(remediate, { approvalId: id }, { key: `remediate:${id}` })
              if (thenFail) throw new Error('failed after writing and scheduling')
            },
          }),
        }),
      }),
      // Another plugin whose action approves through a nested call, then
      // records its own row: one invocation, one Postgres transaction.
      definePlugin({
        id: 'reviews',
        store:
          () =>
          ({ tx }) => {
            const db = isTransaction(tx) ? tx : prisma
            return {
              reviews: resourceStore(
                'review',
                {
                  get: (id: string) => db.approval.findUnique({ where: { id } }),
                  list: () => db.approval.findMany(),
                  create: (data: { id: string }) =>
                    db.approval.create({ data: { id: data.id, status: 'review' } }),
                  update: (id: string, patch: { status: string }) =>
                    db.approval.update({ where: { id }, data: patch }),
                  delete: async (id: string) => {
                    await db.approval.delete({ where: { id } })
                  },
                },
                { serves: ApprovalSchema },
              ),
            }
          },
        actions: (action) => ({
          conclude: action({
            input: z.object({ id: z.string(), thenFail: z.boolean().optional() }),
            execute: async ({ id, thenFail }, ctx) => {
              await ctx.invoke('approvals.approve', { id })
              // The row the nested call just wrote, in the same transaction.
              await ctx.store.reviews.update(id, { status: 'concluded' })
              if (thenFail) throw new Error('failed after the nested approval')
            },
          }),
        }),
      }),
    ],
  })

  // Fails inside the Postgres transaction after the action finished and its
  // records were appended, as a commit-time constraint would.
  let failCommit = false
  const transactions: TransactionRunner = {
    run: (work) =>
      prisma.$transaction(async (tx) => {
        const result = await work(tx)
        if (failCommit) throw new Error('commit failed')
        return result
      }),
  }

  const process = (runner_: 'plain' | 'failing' = 'plain') =>
    createRuntime({
      app,
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      outbox: prismaOutbox(prisma),
      transactions: runner_ === 'failing' ? transactions : prismaTransactions(prisma),
      runners: { background: runner },
      defaultRunner: 'background',
      log: silentSink,
    })

  return {
    process,
    queued,
    setQueueDown: (down: boolean) => void (queueDown = down),
    failNextCommit: () => void (failCommit = true),
  }
}

describe('prismaOutbox, in Postgres', () => {
  it('is the model PRAXEM_OUTBOX_MODEL tells you to add', () => {
    const schema = readFileSync(new URL('./schema.prisma', import.meta.url), 'utf8')
    expect(schema.replace(/\s+/g, ' ')).toContain(PRAXEM_OUTBOX_MODEL.replace(/\s+/g, ' '))
  })

  it('commits the job with the approval, and the dispatcher sends it under its key', async () => {
    const { process, queued } = setup()
    const runtime = process()
    await runtime.invoke('approvals.approve', { id: 'apr_1' }, { principal })
    await runtime.drainProjections()

    expect(await prisma.approval.count()).toBe(1)
    expect(queued.map((entry) => entry.options.key)).toEqual(['remediate:apr_1'])
    expect(await prisma.praxemOutbox.count()).toBe(0)
  })

  it('rolls the job back with the approval', async () => {
    const { process, queued } = setup()
    const runtime = process()
    await expect(
      runtime.invoke('approvals.approve', { id: 'apr_1', thenFail: true }, { principal }),
    ).rejects.toThrow()
    await runtime.drainProjections()

    expect(await prisma.approval.count()).toBe(0)
    expect(await prisma.praxemOutbox.count()).toBe(0)
    expect(queued).toEqual([])
  })

  it('commits a nested call with its caller, in one transaction', async () => {
    const { process, queued } = setup()
    const runtime = process()
    await runtime.invoke('reviews.conclude', { id: 'apr_1' }, { principal })
    await runtime.drainProjections()

    expect(await prisma.approval.findUnique({ where: { id: 'apr_1' } })).toEqual({
      id: 'apr_1',
      status: 'concluded',
    })
    expect(queued.map((entry) => entry.options.key)).toEqual(['remediate:apr_1'])
  })

  it('rolls a nested call back with its caller', async () => {
    const { process, queued } = setup()
    const runtime = process()
    await expect(
      runtime.invoke('reviews.conclude', { id: 'apr_1', thenFail: true }, { principal }),
    ).rejects.toThrow()
    await runtime.drainProjections()

    expect(await prisma.approval.count()).toBe(0)
    expect(await prisma.praxemOutbox.count()).toBe(0)
    expect(queued).toEqual([])
  })

  it('rolls back the rows it appended when the commit fails after the action', async () => {
    const { process, queued, failNextCommit } = setup()
    const runtime = process('failing')
    failNextCommit()
    await expect(
      runtime.invoke('approvals.approve', { id: 'apr_1' }, { principal }),
    ).rejects.toThrow()
    await runtime.drainProjections()

    expect(await prisma.approval.count()).toBe(0)
    expect(await prisma.praxemOutbox.count()).toBe(0)
    expect(queued).toEqual([])
  })

  it('keeps the job in the database through a crash before the enqueue', async () => {
    const { process, queued, setQueueDown } = setup()
    setQueueDown(true)
    await process().invoke('approvals.approve', { id: 'apr_1' }, { principal })
    expect(queued).toEqual([])

    const rows = await prismaOutbox(prisma).pending()
    expect(rows.filter(isJobRecord).map((record) => record.options.key)).toEqual([
      'remediate:apr_1',
    ])

    // The crashed process still holds the delivery lease until it lapses.
    await prisma.praxemOutboxLease.updateMany({ data: { expiresAt: new Date(0) } })
    setQueueDown(false)
    await process().drainProjections()
    expect(queued.map((entry) => entry.options.key)).toEqual(['remediate:apr_1'])
  })

  it('writes a retried request’s job once', async () => {
    const { process, setQueueDown } = setup()
    setQueueDown(true)
    const runtime = process()
    await runtime.invoke('approvals.approve', { id: 'apr_1' }, { principal, requestKey: 'r1' })
    // A second approval of the same plan, retried under another request key,
    // schedules the same intent: one row.
    await prisma.approval.deleteMany()
    await runtime.invoke('approvals.approve', { id: 'apr_1' }, { principal, requestKey: 'r2' })
    const jobs = (await prismaOutbox(prisma).pending()).filter(isJobRecord)
    expect(jobs.map((record) => record.id)).toEqual(['job:remediate:apr_1'])
  })

  it('reads back what it wrote, in the order it was written', async () => {
    const outbox = prismaOutbox(prisma)
    const record = (id: string): OutboxRecord => ({
      kind: 'projection',
      id,
      topic: 'resource/note/n1',
      frame: { t: 'resource.invalidated', resource: { type: 'note', id: 'n1' } },
      invocationId: 'inv_1',
      createdAt: new Date().toISOString(),
    })
    await outbox.append([record('p2'), record('p1'), record('p3')])
    expect((await outbox.pending()).map((entry) => entry.id)).toEqual(['p2', 'p1', 'p3'])
    await outbox.markDelivered(['p1'])
    expect((await outbox.pending()).map((entry) => entry.id)).toEqual(['p2', 'p3'])
  })
})

// Bug class: two processes both believing they hold delivery, so a cancel one
// hands over late takes back a job the other queued behind it.
describe('prismaOutbox delivery lease, in Postgres', () => {
  it('reads projections past the jobs, for a process without the lease', async () => {
    const outbox = prismaOutbox(prisma)
    const createdAt = new Date().toISOString()
    await outbox.append([
      {
        kind: 'job',
        id: 'job:k',
        runner: 'background',
        job: { actionId: 'approvals.remediate', principal },
        options: { key: 'k' },
        invocationId: 'inv_1',
        createdAt,
      },
      {
        kind: 'projection',
        id: 'p1',
        topic: 'resource/note/n1',
        frame: { t: 'resource.invalidated', resource: { type: 'note', id: 'n1' } },
        invocationId: 'inv_1',
        createdAt,
      },
    ])

    const read = await outbox.pending(1, { projectionsOnly: true })

    expect(read.map((record) => record.id)).toEqual(['p1'])
  })

  it('is held by one process at a time, renewed by its holder', async () => {
    const outbox = prismaOutbox(prisma)

    const taken = await Promise.all([outbox.lease?.('a', 30_000), outbox.lease?.('b', 30_000)])

    expect(taken.filter(Boolean)).toHaveLength(1)
    const holder = taken[0] ? 'a' : 'b'
    expect(await outbox.lease?.(holder, 30_000)).toBe(true)
    expect(await outbox.lease?.(holder === 'a' ? 'b' : 'a', 30_000)).toBe(false)
  })

  it('passes to another once it lapses, or once its holder releases it', async () => {
    const outbox = prismaOutbox(prisma)

    await outbox.lease?.('a', 1)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(await outbox.lease?.('b', 30_000)).toBe(true)

    await outbox.release?.('a')
    expect(await outbox.lease?.('a', 30_000)).toBe(false)
    await outbox.release?.('b')
    expect(await outbox.lease?.('a', 30_000)).toBe(true)
  })
})
