import { memoryStorage, type Storage } from '@noda/core'
import { connect, keyspace, type ConnectionOptions, type RedisClient } from './client'
import { createRedisBackplane } from './backplane'
import { createRedisIdempotencyStore } from './idempotency'
import { createRedisOutbox } from './outbox'
import { createRedisThreadStore } from './thread-store'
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

export interface RedisStorageOptions extends ConnectionOptions {
  /** How long a thread log lives after its last write. Omitted means forever. */
  threadTtlSeconds?: number
  /** How long a completed idempotency result is remembered. */
  idempotencyTtlMs?: number
}

export function redis(
  source: string | RedisClient | null | undefined,
  options: RedisStorageOptions = {},
): Storage {
  // The one deliberate choice a host makes about how durable it is. Memory is
  // a real answer — it is what a test and a first `pnpm dev` want — but it is
  // an answer, not a fallback, which is why it has to be asked for.
  if (source === null || source === undefined) return memoryStorage()

  const key = keyspace(options.namespace)
  const primary = connect(source, options)

  // Pub/sub needs its own connection: a client in subscriber mode may only
  // issue subscribe commands. Duplicating rather than asking for a second one
  // means a caller who supplied a configured client — TLS, sentinel, cluster —
  // does not have to configure it twice.
  const subscriber = primary.owned
    ? connect(source, options)
    : { client: primary.client.duplicate(), owned: true, ready: () => Promise.resolve() }

  return {
    backplane: createRedisBackplane(primary.client, subscriber.client, { key }),
    threads: createRedisThreadStore(primary.client, {
      key,
      ...(options.threadTtlSeconds !== undefined ? { ttlSeconds: options.threadTtlSeconds } : {}),
    }),
    outbox: createRedisOutbox(primary.client, { key }),
    idempotency: createRedisIdempotencyStore(primary.client, {
      key,
      ...(options.idempotencyTtlMs !== undefined ? { ttlMs: options.idempotencyTtlMs } : {}),
    }),

    // Nothing runs before both connections are up, so an unreachable Redis
    // fails the boot rather than the first request that happens to need it.
    async start() {
      await Promise.all([primary.ready(), waitFor(subscriber.client)])
    },

    async close() {
      // Only what this storage opened. Closing a client the application still
      // holds is the kind of help nobody asked for.
      const closing: Array<Promise<unknown>> = []
      if (primary.owned) closing.push(primary.client.quit())
      if (subscriber.owned) closing.push(subscriber.client.quit())
      await Promise.allSettled(closing)
    },
  }
}

/** A duplicated client connects lazily, so readiness is asked for the same way. */
async function waitFor(client: RedisClient): Promise<void> {
  const status = (): string => client.status
  if (status() === 'ready') return
  // `duplicate()` returns a client that has not connected yet.
  if (status() === 'end' || status() === 'close' || status() === 'wait') await client.connect()
  if (status() === 'ready') return

  await new Promise<void>((resolve, reject) => {
    const settle = (error?: unknown) => {
      client.off('ready', onReady)
      client.off('error', onError)
      if (error) reject(error)
      else resolve()
    }
    const onReady = () => settle()
    const onError = (error: unknown) => settle(error)
    client.once('ready', onReady)
    client.once('error', onError)
  })
}
