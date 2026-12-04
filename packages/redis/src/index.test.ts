import { describe, expect, it } from 'vitest'
import { createLogger, silentSink } from '@praxem/core'
import { connect } from './client'
import { redis } from './index'

const url = process.env.PRAXEM_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379'
const lifecycle = () => ({ signal: new AbortController().signal, log: createLogger(silentSink) })

describe('redis storage', () => {
  it('does not connect a URL-owned client until readiness is requested', async () => {
    const connection = connect(url)
    expect(connection.client.status).toBe('wait')
    await connection.ready()
    await connection.client.quit()
  })

  it('refuses a supplied object that is not an ioredis client', () => {
    const notAClient = {
      status: 'ready',
      connect: async () => undefined,
      quit: async () => 'OK',
      disconnect: () => undefined,
    }
    expect(() => connect(notAClient)).toThrow('needs an ioredis 5 or 6 client')
  })

  it('runs in memory when asked for nothing', async () => {
    const storage = redis(null)

    // Not a stub: a working thread log, which is what makes `null` a real
    // choice rather than a placeholder.
    const thread = await storage.threads.create({ id: 'thread_1', orgId: 'org_1' })
    expect(thread.id).toBe('thread_1')
    expect(await storage.threads.get('thread_1')).toMatchObject({ orgId: 'org_1' })
  })

  it('treats an absent environment variable as the same deliberate choice', () => {
    expect(() => redis(process.env.PRAXEM_TEST_REDIS_URL ?? null)).not.toThrow()
  })

  it('builds every port from a URL', async () => {
    const storage = redis(url, { namespace: `seam_${Date.now()}` })

    // All four, or none: a Redis thread log with an in-memory outbox loses
    // exactly the deliveries the outbox exists to survive.
    expect(storage.backplane).toBeDefined()
    expect(storage.threads).toBeDefined()
    expect(storage.outbox).toBeDefined()
    expect(storage.idempotency).toBeDefined()

    await storage.start?.(lifecycle())
    const thread = await storage.threads.create({ id: 'seam_1', orgId: 'org_1' })
    expect(thread.id).toBe('seam_1')
    await storage.close?.()
  })

  it('fails to start when Redis is not there, rather than failing later', async () => {
    // Port 1 is not a Redis. The boot is where this should be discovered.
    const storage = redis('redis://127.0.0.1:1', {
      redisOptions: { retryStrategy: () => null },
    })

    await expect(storage.start?.(lifecycle())).rejects.toThrow()
    await storage.close?.()
  })

  it('leaves a client the application supplied open', async () => {
    const connection = connect(url)
    await connection.ready()

    const storage = redis(connection.client, { namespace: `borrowed_${Date.now()}` })
    await storage.start?.(lifecycle())
    await storage.close?.()

    // Still usable: closing something the application still holds is the kind
    // of help nobody asked for.
    expect(await connection.client.ping()).toBe('PONG')
    await connection.client.quit()
  })
})
