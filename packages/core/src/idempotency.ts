/**
 * Request-level deduplication.
 *
 * An invocation id deduplicates attempts at one invocation. It does nothing
 * about a scheduler that fires twice, a queue that redelivers, or a client that
 * retries a POST — each of those creates a *different* invocation of the same
 * intent, and three of the four callers that matter (cron, queue, API key)
 * retry by default while none of them can see whether the previous attempt
 * wrote anything.
 *
 * So the caller names the intent, and the runtime guarantees it runs once.
 */
export type IdempotencyOutcome =
  /** Nothing has claimed this key; the caller should execute. */
  | { status: 'fresh' }
  /** Another attempt is mid-flight. Retrying later is safe; racing is not. */
  | { status: 'in_flight' }
  /** Already executed. The stored result is returned without running again. */
  | { status: 'done'; result: unknown }

export interface IdempotencyStore {
  /** Claim a key, or report what happened to it. */
  begin(key: string): Promise<IdempotencyOutcome>
  /** Record the result so a repeat returns it rather than re-executing. */
  complete(key: string, result: unknown): Promise<void>
  /** Release a claim so a genuine retry can proceed after a failure. */
  release(key: string): Promise<void>
}

export interface MemoryIdempotencyOptions {
  /**
   * How long a completed result is remembered. Beyond this a repeat executes
   * again, which is the honest trade: keeping every outcome forever is a leak,
   * and a retry arriving days later is not the case this protects.
   */
  ttlMs?: number
  now?: () => number
}

export function createMemoryIdempotencyStore(
  options: MemoryIdempotencyOptions = {},
): IdempotencyStore {
  const ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000
  const now = options.now ?? (() => Date.now())

  const claims = new Map<string, { result?: unknown; done: boolean; at: number }>()

  const expire = (): void => {
    const cutoff = now() - ttlMs
    for (const [key, claim] of claims) {
      if (claim.done && claim.at < cutoff) claims.delete(key)
    }
  }

  return {
    async begin(key) {
      expire()
      const existing = claims.get(key)

      if (!existing) {
        claims.set(key, { done: false, at: now() })
        return { status: 'fresh' }
      }

      return existing.done ? { status: 'done', result: existing.result } : { status: 'in_flight' }
    },

    async complete(key, result) {
      claims.set(key, { result, done: true, at: now() })
    },

    async release(key) {
      const existing = claims.get(key)
      if (existing && !existing.done) claims.delete(key)
    },
  }
}
