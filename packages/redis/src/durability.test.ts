import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { ProjectionRecord } from '@praxem/core'
import { connect, keyspace, type IoRedis } from './client'
import { createRedisIdempotencyStore } from './idempotency'
import { createRedisOutbox } from './outbox'

const url = process.env.PRAXEM_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379'
let client: IoRedis

beforeAll(async () => {
  const connection = connect(url)
  client = connection.client
  await connection.ready()
})

afterEach(async () => {
  const keys = await client.keys('praxem:test_durability:*')
  if (keys.length > 0) await client.del(...keys)
})

afterAll(async () => {
  await client.quit().catch(() => {})
})

const key = keyspace('test_durability')
const record = (id: string): ProjectionRecord => ({
  id,
  topic: `todo/${id}`,
  frame: { t: 'resource.updated', resource: { type: 'todo', id }, data: { id } },
  invocationId: `inv_${id}`,
  createdAt: new Date().toISOString(),
})

describe.runIf(process.env.PRAXEM_SKIP_REDIS !== '1')('redis outbox', () => {
  const outbox = () => createRedisOutbox(client, { key })

  it('returns what is pending, oldest first, and forgets it once delivered', async () => {
    const box = outbox()
    await box.append([record('a'), record('b')])
    await box.append([record('c')])

    const pending = await box.pending()
    expect(pending.map((entry) => entry.id)).toEqual(['a', 'b', 'c'])

    await box.markDelivered(['a', 'b'])
    expect((await box.pending()).map((entry) => entry.id)).toEqual(['c'])

    await box.markDelivered(['c'])
    expect(await box.pending()).toEqual([])
  })

  it('survives the process that recorded it', async () => {
    // Written by one store instance, read by another — which is the whole
    // reason the outbox exists rather than publishing straight to the
    // backplane.
    await outbox().append([record('durable')])
    expect((await outbox().pending()).map((entry) => entry.id)).toEqual(['durable'])
  })

  it('honours a limit', async () => {
    const box = outbox()
    await box.append([record('1'), record('2'), record('3')])
    expect(await box.pending(2)).toHaveLength(2)
  })

  it('drops an id whose record another drainer already delivered', async () => {
    const box = outbox()
    await box.append([record('gone'), record('kept')])

    // The window between `pending` and `markDelivered` in another process.
    await client.hdel(key('outbox', 'records'), 'gone')

    const pending = await box.pending()
    expect(pending.map((entry) => entry.id)).toEqual(['kept'])
    // And the dangling index entry is cleaned up rather than returned forever.
    expect(await client.zcard(key('outbox'))).toBe(1)
  })
})

describe.runIf(process.env.PRAXEM_SKIP_REDIS !== '1')('redis idempotency', () => {
  const store = () => createRedisIdempotencyStore(client, { key })
  const begin = (idem: ReturnType<typeof store>, k: string, leaseMs = 60_000) =>
    idem.begin(k, { fingerprint: 'fp', leaseMs })

  it('lets one attempt claim and reports the rest in flight', async () => {
    const idem = store()
    const first = await begin(idem, 'k1')
    expect(first.status).toBe('fresh')
    expect(await begin(idem, 'k1')).toEqual({ status: 'in_flight' })
  })

  it('replays a stored result instead of executing again', async () => {
    const idem = store()
    const claim = await begin(idem, 'k2')
    if (claim.status !== 'fresh') throw new Error('expected a fresh claim')

    expect(await idem.complete('k2', { token: claim.token, result: { output: 42 } })).toBe(true)
    expect(await begin(idem, 'k2')).toEqual({ status: 'done', result: { output: 42 } })
  })

  it('refuses a key reused for a different request', async () => {
    const idem = store()
    await begin(idem, 'k3')
    expect(await idem.begin('k3', { fingerprint: 'different', leaseMs: 60_000 })).toEqual({
      status: 'mismatch',
    })
  })

  it('lets a new attempt take over an expired lease, and fences the old one', async () => {
    const idem = store()
    const first = await begin(idem, 'k4', 60)
    if (first.status !== 'fresh') throw new Error('expected a fresh claim')

    await new Promise((resolve) => setTimeout(resolve, 120))
    const second = await begin(idem, 'k4')
    if (second.status !== 'fresh') throw new Error('expected takeover')
    expect(second.token).not.toBe(first.token)

    // The first attempt may still be alive and slow. Completing over the newer
    // one would publish an outcome the current attempt never produced.
    expect(await idem.complete('k4', { token: first.token, result: { output: 'zombie' } })).toBe(
      false,
    )
    expect(await begin(idem, 'k4')).toEqual({ status: 'in_flight' })

    expect(await idem.complete('k4', { token: second.token, result: { output: 'real' } })).toBe(
      true,
    )
    expect(await begin(idem, 'k4')).toEqual({ status: 'done', result: { output: 'real' } })
  })

  it('renews only the live attempt that still owns the claim', async () => {
    const idem = store()
    const first = await begin(idem, 'renew', 500)
    if (first.status !== 'fresh') throw new Error('expected a fresh claim')

    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(await idem.renew('renew', first.token, 500)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(await begin(idem, 'renew', 500)).toEqual({ status: 'in_flight' })

    expect(await idem.renew('renew', 'another-token', 500)).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 550))
    expect(await idem.renew('renew', first.token, 500)).toBe(false)
  })

  it('releases only its own claim', async () => {
    const idem = store()
    const claim = await begin(idem, 'k5')
    if (claim.status !== 'fresh') throw new Error('expected a fresh claim')

    await idem.release('k5', 'someone-elses-token')
    expect(await begin(idem, 'k5')).toEqual({ status: 'in_flight' })

    await idem.release('k5', claim.token)
    expect((await begin(idem, 'k5')).status).toBe('fresh')
  })

  it('forgets a completed claim whose attempt then failed, so a retry executes', async () => {
    // `complete` runs inside the invocation's transaction. If the commit then
    // fails, the runtime releases: replaying the recorded outcome would report
    // success for work that rolled back.
    const idem = store()
    const claim = await begin(idem, 'k6')
    if (claim.status !== 'fresh') throw new Error('expected a fresh claim')

    await idem.complete('k6', { token: claim.token, result: { output: 'rolled back' } })
    await idem.release('k6', claim.token)

    expect((await begin(idem, 'k6')).status).toBe('fresh')
  })

  it("does not let another attempt's release remove a completed claim", async () => {
    const idem = store()
    const claim = await begin(idem, 'k7')
    if (claim.status !== 'fresh') throw new Error('expected a fresh claim')
    await idem.complete('k7', { token: claim.token, result: { output: 'done' } })

    await idem.release('k7', 'a-superseded-attempt')

    expect(await begin(idem, 'k7')).toEqual({ status: 'done', result: { output: 'done' } })
  })

  it('gives exactly one of many racing attempts the claim', async () => {
    const idem = store()
    const claims = await Promise.all(Array.from({ length: 25 }, () => begin(idem, 'race')))

    // The reason every operation is a script: read-then-write here lets two
    // workers both see "no claim" and both execute.
    expect(claims.filter((claim) => claim.status === 'fresh')).toHaveLength(1)
    expect(claims.filter((claim) => claim.status === 'in_flight')).toHaveLength(24)
  })
})

// Bug class: two processes both believing they hold delivery, so a cancel one
// hands over late takes back a job the other queued behind it.
describe.runIf(process.env.PRAXEM_SKIP_REDIS !== '1')('redis outbox delivery lease', () => {
  const outbox = () => createRedisOutbox(client, { key })

  it('is held by one process at a time, renewed by its holder', async () => {
    const taken = await Promise.all([outbox().lease?.('a', 30_000), outbox().lease?.('b', 30_000)])

    expect(taken.filter(Boolean)).toHaveLength(1)
    const holder = taken[0] ? 'a' : 'b'
    expect(await outbox().lease?.(holder, 30_000)).toBe(true)
    expect(await outbox().lease?.(holder === 'a' ? 'b' : 'a', 30_000)).toBe(false)
  })

  it('passes to another once it lapses, or once its holder releases it', async () => {
    await outbox().lease?.('a', 5)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await outbox().lease?.('b', 30_000)).toBe(true)

    await outbox().release?.('a')
    expect(await outbox().lease?.('a', 30_000)).toBe(false)
    await outbox().release?.('b')
    expect(await outbox().lease?.('a', 30_000)).toBe(true)
  })
})
