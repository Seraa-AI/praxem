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
  /**
   * Nothing holds this key, or the attempt that did has gone quiet long enough
   * to be presumed dead. The caller executes, carrying `token` as proof that
   * this attempt is the current one.
   */
  | { status: 'fresh'; token: string }
  /** Another attempt holds a live lease. Retrying later is safe; racing is not. */
  | { status: 'in_flight' }
  /** Already executed. The stored result is returned without running again. */
  | { status: 'done'; result: unknown }
  /**
   * This key was used for a different request.
   *
   * A key names an intent, so the same key with different arguments is a
   * caller's bug — and the dangerous resolution is to run it, since the caller
   * believes they are deduplicating while two different things execute.
   * Refusing is the only answer that cannot silently do the wrong one.
   */
  | { status: 'mismatch' }

export interface BeginOptions {
  /**
   * Identifies *what* is being asked, so the same key with different arguments
   * is caught rather than served the wrong stored result.
   */
  fingerprint: string
  /**
   * How long this attempt may hold the key without finishing.
   *
   * A claim with no expiry blocks the intent forever the first time a process
   * dies mid-invocation, which is the failure this exists to survive.
   */
  leaseMs: number
}

export interface IdempotencyStore {
  /** Claim a key, or report what happened to it. */
  begin(key: string, options: BeginOptions): Promise<IdempotencyOutcome>
  /**
   * Keep a live attempt's claim from expiring while useful work continues.
   *
   * The extension is conditional on `token`. `false` means ownership was lost
   * or the lease already expired; the caller must stop and must not publish an
   * outcome. Extending a lease without comparing its token can revive another
   * process's claim and defeats the fence.
   */
  renew(key: string, token: string, leaseMs: number): Promise<boolean>
  /**
   * Record the result so a repeat returns it rather than re-executing.
   *
   * `token` is checked: an attempt whose lease expired and was taken over by
   * another must not complete over the newer one's work. `tx` is the
   * invocation's transaction where the store can join it, which is what closes
   * the window between committing the work and remembering that it happened.
   */
  complete(key: string, options: { token: string; result: unknown; tx?: unknown }): Promise<boolean>
  /**
   * The attempt holding `token` failed before its outcome committed: forget
   * the claim, so a retry executes instead of returning that outcome.
   *
   * Including a claim already marked complete. `complete` runs inside the
   * invocation's transaction, so a commit that then fails leaves an outcome
   * recorded for work that never happened — and a retry that returned it would
   * report success for a rolled-back write. The token check still keeps a
   * superseded attempt from removing the claim of the one that replaced it.
   *
   * A store that joins the transaction (`tx` on `complete`) has nothing to
   * forget: its record rolls back with the work. One that cannot — Redis —
   * still has a window if the process dies between the failed commit and this
   * call; closing that needs reconciliation, not this.
   */
  release(key: string, token: string): Promise<void>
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

  interface Claim {
    fingerprint: string
    token: string
    done: boolean
    result?: unknown
    /** When the result was stored, for expiry. */
    at: number
    /** When an unfinished attempt stops being believed. */
    leaseUntil: number
  }

  const claims = new Map<string, Claim>()
  let tokens = 0
  /**
   * Completed claims in the order they completed, so expiry reads only the
   * front — what can have expired — rather than every claim on every call.
   * Scanning them all made each keyed invocation cost more than the last for
   * a whole TTL, and blocked the event loop for everyone while it did.
   */
  const finished: Array<{ key: string; at: number }> = []
  let head = 0

  const expire = (): void => {
    const cutoff = now() - ttlMs
    while (head < finished.length) {
      const oldest = finished[head]
      if (!oldest || oldest.at >= cutoff) break
      head++
      // Only if this is still the completion it records: the key may have
      // been claimed again since.
      const claim = claims.get(oldest.key)
      if (claim?.done && claim.at === oldest.at) claims.delete(oldest.key)
    }
    // Drop the consumed prefix once it is most of the array.
    if (head > 1024 && head * 2 > finished.length) {
      finished.splice(0, head)
      head = 0
    }
  }

  return {
    async begin(key, { fingerprint, leaseMs }) {
      expire()
      const existing = claims.get(key)

      if (!existing) {
        const token = `att_${++tokens}`
        claims.set(key, {
          fingerprint,
          token,
          done: false,
          at: now(),
          leaseUntil: now() + leaseMs,
        })
        return { status: 'fresh', token }
      }

      // Checked before anything else: serving a stored result for a different
      // request is worse than refusing, and running it is worse still.
      if (existing.fingerprint !== fingerprint) return { status: 'mismatch' }
      if (existing.done) return { status: 'done', result: existing.result }
      if (existing.leaseUntil > now()) return { status: 'in_flight' }

      // The lease lapsed, so the attempt holding it is presumed dead. A new
      // token means the old one can no longer complete over this one — it may
      // still be alive and simply slow.
      const token = `att_${++tokens}`
      claims.set(key, { ...existing, token, leaseUntil: now() + leaseMs })
      return { status: 'fresh', token }
    },

    async complete(key, { token, result }) {
      const existing = claims.get(key)
      // A zombie completing over a live attempt would publish an outcome the
      // current one never produced.
      if (!existing || existing.token !== token) {
        return false
      }
      // The acknowledgement may have been lost after the outcome was stored.
      // The same owner completing again is accepted without replacing the
      // first result; completion itself must be idempotent too.
      if (existing.done) return true
      if (existing.leaseUntil <= now()) return false

      const at = now()
      claims.set(key, { ...existing, result, done: true, at })
      finished.push({ key, at })
      return true
    },

    async renew(key, token, leaseMs) {
      const existing = claims.get(key)
      if (!existing || existing.done || existing.token !== token || existing.leaseUntil <= now()) {
        return false
      }

      existing.leaseUntil = now() + leaseMs
      return true
    },

    async release(key, token) {
      const existing = claims.get(key)
      if (existing && existing.token === token) claims.delete(key)
    },
  }
}
