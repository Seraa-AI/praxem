import { describe, expect, it } from 'vitest'
import { createMemoryIdempotencyStore } from './idempotency'

const lease = { fingerprint: 'f', leaseMs: 1_000 }

async function completed(store: ReturnType<typeof createMemoryIdempotencyStore>, key: string) {
  const claim = await store.begin(key, lease)
  if (claim.status !== 'fresh') throw new Error(`expected a fresh claim for ${key}`)
  await store.complete(key, { token: claim.token, result: key })
}

describe('memory idempotency store expiry', () => {
  it('keeps a completed result for its TTL, then forgets it', async () => {
    let clock = 0
    const store = createMemoryIdempotencyStore({ ttlMs: 100, now: () => clock })
    await completed(store, 'a')

    clock = 99
    expect(await store.begin('a', lease)).toEqual({ status: 'done', result: 'a' })
    clock = 101
    expect(await store.begin('a', lease)).toMatchObject({ status: 'fresh' })
  })

  it('expires in completion order, and keeps what has not expired', async () => {
    let clock = 0
    const store = createMemoryIdempotencyStore({ ttlMs: 100, now: () => clock })
    await completed(store, 'early')
    clock = 50
    await completed(store, 'late')

    clock = 120
    // `early` is past its TTL; `late` completed at 50 and is not.
    expect(await store.begin('late', lease)).toEqual({ status: 'done', result: 'late' })
    expect(await store.begin('early', lease)).toMatchObject({ status: 'fresh' })
  })

  it('does not expire a key claimed again after its first completion expired', async () => {
    let clock = 0
    const store = createMemoryIdempotencyStore({ ttlMs: 100, now: () => clock })
    await completed(store, 'k')
    clock = 200
    // Expired, so this is a fresh attempt — which then completes anew.
    await completed(store, 'k')
    clock = 250
    expect(await store.begin('k', lease)).toEqual({ status: 'done', result: 'k' })
  })

  it('costs the same per call however many results it holds', async () => {
    const store = createMemoryIdempotencyStore()
    const timeFor = async (count: number, offset: number) => {
      const started = performance.now()
      for (let index = 0; index < count; index++) await completed(store, `k${offset + index}`)
      return (performance.now() - started) / count
    }
    await timeFor(2_000, 0)
    const early = await timeFor(2_000, 2_000)
    await timeFor(20_000, 4_000)
    const late = await timeFor(2_000, 24_000)
    // Scanning every claim made the late batch ~10x slower than the early one.
    expect(late).toBeLessThan(early * 4)
  })
})
