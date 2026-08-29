import { memoryStorage, type Storage } from '@noda/core'
import type { RedisClient } from './client'
export { connect, keyspace } from './client'
export type { Connection, ConnectionOptions, RedisClient } from './client'
export { createRedisThreadStore } from './thread-store'
export type { RedisThreadStoreOptions } from './thread-store'
export { createRedisBackplane } from './backplane'
export type { RedisBackplaneOptions } from './backplane'

/**
 * Redis-backed storage, and the one switch between developing and deploying.
 *
 * ```ts
 * createNoda({ app, storage: redis(process.env.REDIS_URL ?? null) })
 * ```
 *
 * The argument is a URL, a client you already have, or `null` — so a host says
 * where its data lives once and never writes a conditional about it. That
 * matters more than it looks: the branch it replaces is the one place an
 * application decides how durable it is, and it should read as a fact rather
 * than as plumbing.
 */

export interface RedisStorageOptions {
  /**
   * Close the client when `Noda.close()` is called.
   *
   * Defaults to true for a URL — the storage made that client, so it owns it —
   * and false for a client you passed in, because closing something the
   * application still holds is the kind of help nobody asked for.
   */
  owns?: boolean
}

export function redis(
  source: string | RedisClient | null | undefined,
  options: RedisStorageOptions = {},
): Storage {
  if (source === null || source === undefined) return memoryStorage()

  void options
  // Deliberately a refusal rather than a fallback. Silently returning memory
  // storage would give a deployment that asked for Redis a runtime that keeps
  // nothing across a restart and reaches no second process — durable-looking,
  // and wrong in exactly the situations durability was wanted for. Failing at
  // boot is recoverable; discovering it from a customer is not.
  throw new Error(
    'Redis-backed storage is not implemented yet: the thread log (Streams), backplane (pub/sub), ' +
      'outbox and idempotency store are still in-memory only. Pass `null` to run in memory ' +
      'deliberately, or track the follow-up in TODO.md ("Durability is in-memory").',
  )
}
