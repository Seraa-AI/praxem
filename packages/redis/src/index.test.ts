import { describe, expect, it } from 'vitest'
import { redis } from './index'

describe('redis storage', () => {
  it('runs in memory when asked for nothing', async () => {
    const storage = redis(null)

    // Not a stub: a working thread log, which is what makes `null` a real
    // choice rather than a placeholder.
    const thread = await storage.threads.create({ id: 'thread_1', orgId: 'org_1' })
    expect(thread.id).toBe('thread_1')
    expect(await storage.threads.get('thread_1')).toMatchObject({ orgId: 'org_1' })
  })

  it('treats an absent environment variable as the same deliberate choice', () => {
    expect(() => redis(process.env.NODA_TEST_REDIS_URL ?? null)).not.toThrow()
  })

  it('refuses a URL rather than quietly running in memory', () => {
    // The failure this prevents: a deployment that asked for durability, got
    // memory, and only found out when a restart lost the queue.
    expect(() => redis('redis://127.0.0.1:6379')).toThrow(/not implemented yet/)
  })
})
