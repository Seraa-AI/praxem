import { memoryStorage, type Logger, type Storage } from '@praxem/core'
import { spreadIf } from '@praxem/core'
import { connect, keyspace, type ConnectionOptions, type IoRedis, type RedisClient } from './client'
import { createRedisBackplane } from './backplane'
import { createRedisIdempotencyStore } from './idempotency'
import { createRedisOutbox } from './outbox'
import { createRedisThreadStore } from './thread-store'
export { connect, keyspace } from './client'
export type { Connection, ConnectionOptions, IoRedis, RedisClient } from './client'
export { createRedisThreadStore } from './thread-store'
export type { RedisThreadStoreOptions } from './thread-store'
export { createRedisBackplane } from './backplane'
export type { RedisBackplaneOptions } from './backplane'

/**
 * Redis-backed storage, and the one switch between developing and deploying.
 *
 * ```ts
 * createPraxem({ app, storage: redis(process.env.REDIS_URL ?? null) })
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
  let log: Logger | undefined

  // Pub/sub needs its own connection: a client in subscriber mode may only
  // issue subscribe commands. Duplicating rather than asking for a second one
  // means a caller who supplied a configured client — TLS, sentinel, cluster —
  // does not have to configure it twice.
  const subscriber = primary.owned
    ? connect(source, options)
    : {
        client: primary.client.duplicate({ lazyConnect: true }),
        owned: true,
        ready: () => Promise.resolve(),
      }

  return {
    backplane: createRedisBackplane(primary.client, subscriber.client, {
      key,
      onError: (error, channel) =>
        log?.error('redis.backplane-failed', 'A Redis backplane operation failed.', {
          error,
          channel,
        }),
    }),
    threads: createRedisThreadStore(primary.client, {
      key,
      ...spreadIf('ttlSeconds', options.threadTtlSeconds),
    }),
    outbox: createRedisOutbox(primary.client, { key }),
    idempotency: createRedisIdempotencyStore(primary.client, {
      key,
      ...spreadIf('ttlMs', options.idempotencyTtlMs),
    }),

    // Nothing runs before both connections are up, so an unreachable Redis
    // fails the boot rather than the first request that happens to need it.
    async start(context) {
      log = context.log
      await Promise.all([primary.ready(context.signal), waitFor(subscriber.client, context.signal)])
    },

    async close() {
      // Only what this storage opened. Closing a client the application still
      // holds is the kind of help nobody asked for.
      const closing: Array<Promise<unknown>> = []
      if (primary.owned) closing.push(closeClient(primary.client))
      if (subscriber.owned) closing.push(closeClient(subscriber.client))
      const settled = await Promise.allSettled(closing)
      const errors = settled.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      )
      if (errors.length > 0)
        throw new AggregateError(errors, 'One or more Redis connections failed to close')
      log = undefined
    },
  }
}

async function closeClient(client: IoRedis): Promise<void> {
  if (client.status === 'ready') {
    await client.quit()
    return
  }

  // There is no server to acknowledge QUIT while startup is pending or has
  // failed. `disconnect()` is the ioredis operation that cancels reconnects
  // and releases the socket immediately in that state.
  client.disconnect()
}

/** A duplicated client connects lazily, so readiness is asked for the same way. */
async function waitFor(client: IoRedis, signal?: AbortSignal): Promise<void> {
  const status = (): string => client.status
  if (status() === 'ready') return
  if (signal?.aborted) throw signal.reason
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const settle = (error?: unknown) => {
      if (settled) return
      settled = true
      client.off('ready', onReady)
      client.off('error', onError)
      client.off('end', onEnd)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve()
    }
    const onReady = () => settle()
    const onError = (error: unknown) => settle(error)
    const onEnd = () => settle(new Error('Redis subscriber ended before becoming ready'))
    const onAbort = () => settle(signal?.reason ?? new Error('Redis startup was aborted'))
    client.once('ready', onReady)
    client.once('error', onError)
    client.once('end', onEnd)
    signal?.addEventListener('abort', onAbort, { once: true })
    // `duplicate()` is lazy so construction stays side-effect free. Attach the
    // error listener before connect; otherwise ioredis reports the expected
    // boot failure as an unhandled EventEmitter error as well as rejecting it.
    if (status() === 'end' || status() === 'wait') void client.connect().catch(settle)
    if (status() === 'ready') settle()
  })
}
