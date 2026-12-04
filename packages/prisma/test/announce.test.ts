import { PrismaPg } from '@prisma/adapter-pg'
import {
  announcements,
  createMemoryBackplane,
  createMemoryThreadStore,
  createRuntime,
  defineApp,
  silentSink,
} from '@praxem/core'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { prismaOutbox } from '../src/index'
import { PrismaClient } from './generated/client'
import { TEST_DATABASE_URL } from './prisma.config'

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: TEST_DATABASE_URL }) })
afterAll(() => prisma.$disconnect())
beforeEach(async () => {
  await prisma.praxemOutbox.deleteMany()
  await prisma.approval.deleteMany()
})

/**
 * Seraa's collaboration server saves a note's body with its own Prisma
 * client, and runs no Praxem runtime. It announces the change in the same
 * transaction; the API process delivers it.
 */
function apiProcess() {
  const backplane = createMemoryBackplane()
  const frames: string[] = []
  void backplane.subscribe('resource/approval/apr_1', (frame) => void frames.push(frame.t))
  const runtime = createRuntime({
    app: defineApp({ plugins: [] }),
    backplane,
    threads: createMemoryThreadStore(),
    outbox: prismaOutbox(prisma),
    log: silentSink,
  })
  return { runtime, frames }
}

const collabSaves = (fail: boolean) =>
  prisma.$transaction(async (tx) => {
    await tx.approval.create({ data: { id: 'apr_1', status: 'edited' } })
    await prismaOutbox(prisma).append(
      announcements([{ resource: { type: 'approval', id: 'apr_1' } }], { source: 'collab' }),
      tx,
    )
    if (fail) throw new Error('the save failed')
  })

describe('a change written outside the runtime', () => {
  it('is delivered by a process running it, after the writer commits', async () => {
    await collabSaves(false)
    const { runtime, frames } = apiProcess()
    await runtime.drainProjections()

    expect(frames).toEqual(['resource.invalidated'])
    expect(await prisma.praxemOutbox.count()).toBe(0)
  })

  it('is never announced when the write rolls back', async () => {
    await expect(collabSaves(true)).rejects.toThrow()
    const { runtime, frames } = apiProcess()
    await runtime.drainProjections()

    expect(await prisma.approval.count()).toBe(0)
    expect(frames).toEqual([])
  })

  it('re-checks sockets with a revocation made outside the runtime, or not at all', async () => {
    // Legacy code revoking a share during the migration: the row and the
    // re-check of whoever relied on it, in one transaction.
    const revoke = (fail: boolean) =>
      prisma.$transaction(async (tx) => {
        await tx.approval.create({ data: { id: 'apr_1', status: 'revoked' } })
        await prismaOutbox(prisma).append(
          announcements([{ revalidate: { userId: 'bob' } }], { source: 'graphql' }),
          tx,
        )
        if (fail) throw new Error('the revocation failed')
      })
    const backplane = createMemoryBackplane()
    const control: unknown[] = []
    void backplane.subscribe('control/sessions', (message) => void control.push(message))
    const runtime = createRuntime({
      app: defineApp({ plugins: [] }),
      backplane,
      threads: createMemoryThreadStore(),
      outbox: prismaOutbox(prisma),
      log: silentSink,
    })

    await expect(revoke(true)).rejects.toThrow()
    await runtime.drainProjections()
    expect(control).toEqual([])

    await revoke(false)
    await runtime.drainProjections()
    expect(control).toEqual([{ t: 'sessions.revalidate', userId: 'bob' }])
  })
})
