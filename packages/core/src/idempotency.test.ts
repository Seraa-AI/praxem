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

  it('costs about the same per call whether it holds a thousand results or a hundred thousand', async () => {
    // Best of several runs, so a busy machine slows a run without deciding the
    // result. The old scan visited every claim on every call, which made the
    // larger store about a hundred times slower per call; 10x is a wide margin
    // either way.
    const perCall = async (held: number) => {
      const store = createMemoryIdempotencyStore()
      for (let index = 0; index < held; index++) await completed(store, `held${index}`)
      let best = Infinity
      for (let run = 0; run < 5; run++) {
        const started = performance.now()
        for (let index = 0; index < 200; index++) await completed(store, `new${run}-${index}`)
        best = Math.min(best, (performance.now() - started) / 200)
      }
      return best
    }
    const small = await perCall(1_000)
    const large = await perCall(100_000)
    expect(large).toBeLessThan(Math.max(small, 0.001) * 10)
  }, 30_000)
})
