import { PrismaPg } from '@prisma/adapter-pg'
import {
  createMemoryBackplane,
  createMemoryThreadStore,
  createRuntime,
  defineApp,
  definePlugin,
  resourceStore,
  silentSink,
  type EnqueueOptions,
  type Job,
  type Runner,
} from '@praxem/core'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { prismaOutbox, prismaTransactions } from '../src/index'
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

/** Longer than a transaction may stay open here: a model, a provider, a person. */
const WAIT_MS = 600
const TRANSACTION_TIMEOUT_MS = 300

function isTransaction(handle: unknown): handle is Prisma.TransactionClient {
  return typeof handle === 'object' && handle !== null && '$executeRaw' in handle
}

/**
 * A run that starts, waits longer than a Postgres transaction may stay open,
 * then finishes or records its failure: Seraa's agent turn, in one action.
 */
function setup() {
  const queued: Array<{ job: Job; options: EnqueueOptions }> = []
  const runner: Runner = {
    async enqueue(job, options) {
      queued.push({ job, options })
      return options.key ?? 'unkeyed'
    },
  }
  const RunSchema = z.object({ id: z.string(), status: z.string() })
  const app = defineApp({
    plugins: [
      definePlugin({
        id: 'runs',
        store:
          () =>
          ({ tx }) => {
            const db = isTransaction(tx) ? tx : prisma
            // Runs live in the fixture's approval table: an id and a status are all they need.
            return {
              runs: resourceStore(
                'run',
                {
                  get: (id: string) => db.approval.findUnique({ where: { id } }),
                  list: () => db.approval.findMany(),
                  create: (data: { id: string; status: string }) => db.approval.create({ data }),
                  update: (id: string, patch: { status: string }) =>
                    db.approval.update({ where: { id }, data: patch }),
                  delete: async (id: string) => {
                    await db.approval.delete({ where: { id } })
                  },
                },
                { serves: RunSchema },
              ),
            }
          },
        actions: (action) => {
          const start = action({
            input: z.object({ id: z.string() }),
            execute: ({ id }, ctx) => ctx.store.runs.create({ id, status: 'running' }),
          })
          const fail = action({
            input: z.object({ id: z.string() }),
            execute: ({ id }, ctx) => ctx.store.runs.update(id, { status: 'failed' }),
          })
          const finish = action({
            input: z.object({ id: z.string() }),
            execute: ({ id }, ctx) => ctx.store.runs.update(id, { status: 'completed' }),
          })
          const input = z.object({ id: z.string(), fails: z.boolean().optional() })
          const turn = (transaction: false | undefined) =>
            action({
              ...(transaction === false ? { transaction } : {}),
              input,
              execute: async ({ id, fails }, ctx) => {
                await ctx.invoke(start, { id })
                await ctx.schedule(finish, { id }, { key: `follow-up:${id}` })
                await new Promise((resolve) => setTimeout(resolve, WAIT_MS))
                if (fails) {
                  await ctx.invoke(fail, { id })
                  throw new Error('the model refused')
                }
                await ctx.invoke(finish, { id })
              },
            })
          return {
            start,
            fail,
            finish,
            withoutTransaction: turn(false),
            inTransaction: turn(undefined),
          }
        },
      }),
    ],
  })

  const runtime = createRuntime({
    app,
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    outbox: prismaOutbox(prisma),
    transactions: prismaTransactions(prisma, { timeout: TRANSACTION_TIMEOUT_MS }),
    runners: { background: runner },
    defaultRunner: 'background',
    log: silentSink,
  })
  return { runtime, queued }
}

describe('action({ transaction: false }), in Postgres', () => {
  it('outlives the transaction timeout that fails the same body in one transaction', async () => {
    const { runtime } = setup()

    // The default: one interactive transaction for the whole body, which the
    // wait outlasts. Nothing of it commits.
    await expect(
      runtime.invoke('runs.inTransaction', { id: 'held' }, { principal }),
    ).rejects.toThrow()
    expect(await prisma.approval.findUnique({ where: { id: 'held' } })).toBeNull()

    // The same body without one: each step its own short transaction.
    await runtime.invoke('runs.withoutTransaction', { id: 'long' }, { principal })
    expect(await prisma.approval.findUnique({ where: { id: 'long' } })).toMatchObject({
      status: 'completed',
    })
  })

  it('shows its first step to another connection while it waits', async () => {
    const { runtime } = setup()

    const running = runtime.invoke('runs.withoutTransaction', { id: 'r1' }, { principal })
    await new Promise((resolve) => setTimeout(resolve, WAIT_MS / 2))

    // Read on the shared client, outside the run: committed, not merely written.
    expect(await prisma.approval.findUnique({ where: { id: 'r1' } })).toMatchObject({
      status: 'running',
    })
    await running
  })

  it('records a failure that survives the error it records', async () => {
    const { runtime } = setup()

    await expect(
      runtime.invoke('runs.withoutTransaction', { id: 'r1', fails: true }, { principal }),
    ).rejects.toThrow()

    expect(await prisma.approval.findUnique({ where: { id: 'r1' } })).toMatchObject({
      status: 'failed',
    })
  })

  it('persists what it schedules at the call, delivered before it ends, kept when it fails', async () => {
    const { runtime, queued } = setup()
    const followUps = () =>
      queued.filter(({ job }) => job.actionId === 'runs.finish').map(({ options }) => options.key)

    const running = runtime.invoke(
      'runs.withoutTransaction',
      { id: 'r1', fails: true },
      { principal },
    )
    await new Promise((resolve) => setTimeout(resolve, WAIT_MS / 2))
    await runtime.drainProjections()

    // Through the outbox and on to its runner while the action still waits:
    // there is no commit for it to wait for.
    expect(followUps()).toEqual(['follow-up:r1'])

    await expect(running).rejects.toThrow()
    expect(followUps()).toEqual(['follow-up:r1'])
  })
})
