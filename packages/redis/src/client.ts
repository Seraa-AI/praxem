import Redis, { type RedisOptions } from 'ioredis'

/** The client this package talks to internally: the ioredis it is built against. */
export type IoRedis = Redis

/**
 * A client an application hands in — any ioredis 5 or 6 instance, with its own
 * TLS, sentinel or cluster setup, so it is not described again here.
 *
 * Structural, and deliberately small. ioredis's `Redis` is a class with private
 * members, so its type is nominal: an application on ioredis 5 passing its
 * client to a package built against 6 is a type error over two identical
 * runtime objects. This names only enough to tell a client from something else;
 * `redis-client.test-d.ts` checks both majors still satisfy it.
 */
export interface RedisClient {
  readonly status: string
  connect(): Promise<unknown>
  quit(): Promise<unknown>
  disconnect(): void
}

/**
 * Whether a supplied client has the commands this package issues.
 *
 * A real check rather than a cast: the structural `RedisClient` cannot carry
 * every command signature across two majors, so this confirms at the boundary
 * that the object is an ioredis client before anything is sent through it, and
 * a fake or a different library fails here with a message rather than later on
 * the first `eval`.
 */
function isIoRedis(client: RedisClient): client is RedisClient & IoRedis {
  return ['eval', 'multi', 'call', 'duplicate', 'publish', 'subscribe'].every(
    (command) => command in client && typeof Reflect.get(client, command) === 'function',
  )
}

export interface Connection {
  client: IoRedis
  /**
   * Resolves when the client can accept commands.
   *
   * Needed because the offline queue is off: a command issued before the
   * connection is up fails rather than waiting, which is right for a running
   * system and wrong for the first moment of one. `Storage.start()` awaits this
   * so nothing runs before Redis is reachable — and a Redis that is not
   * reachable fails the boot rather than the first request.
   */
  ready: (signal?: AbortSignal) => Promise<void>
  /**
   * Whether closing the storage should close this client.
   *
   * True for a client built from a URL, because the storage made it. False for
   * one that was handed in, because closing something the application still
   * holds is the kind of help nobody asked for.
   */
  owned: boolean
}

export interface ConnectionOptions {
  /** Prefix for every key. Lets one Redis carry more than one application. */
  namespace?: string
  /**
   * Passed through when a URL is given. Ignored for a client you supply.
   *
   * Without `replyMapping`: every store here parses RESP2-shaped replies, and a
   * client mapping replies as RESP3 would hand them shapes they do not expect.
   */
  redisOptions?: Omit<RedisOptions, 'replyMapping'>
}

export function connect(source: string | RedisClient, options: ConnectionOptions = {}): Connection {
  if (typeof source !== 'string') {
    if (!isIoRedis(source)) {
      throw new TypeError(
        'redis(client) needs an ioredis 5 or 6 client; the object passed is missing the commands ' +
          'Praxem issues (eval, multi, call, duplicate, publish, subscribe).',
      )
    }
    return { client: source, owned: false, ready: (signal) => ready(source, signal) }
  }

  const client = new Redis(source, {
    ...options.redisOptions,
    // Construction is not startup. Praxem.start() owns the connection boundary,
    // so merely importing a composition root must not open a socket.
    lazyConnect: true,
    // Fail an operation rather than queue it forever. The alternative is a
    // thread write that never resolves and a request that never answers,
    // which reads as a hang rather than as a broken Redis.
    enableOfflineQueue: false,
    maxRetriesPerRequest: 2,
  })

  return { client, owned: true, ready: (signal) => ready(client, signal) }
}

function ready(client: IoRedis, signal?: AbortSignal): Promise<void> {
  if (client.status === 'ready') return Promise.resolve()
  if (signal?.aborted) return Promise.reject(signal.reason)

  return new Promise((resolve, reject) => {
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
    const onEnd = () => settle(new Error('Redis connection ended before becoming ready'))
    const onAbort = () => settle(signal?.reason ?? new Error('Redis startup was aborted'))

    client.once('ready', onReady)
    client.once('error', onError)
    client.once('end', onEnd)
    signal?.addEventListener('abort', onAbort, { once: true })

    if (client.status === 'wait' || client.status === 'end') {
      void client.connect().catch(settle)
    }
    // Close the check/listen race: EventEmitter delivery is synchronous, so
    // readiness may have changed between the check above and listener setup.
    if (client.status === 'ready') settle()
  })
}

/** `praxem:{namespace}:` — every key this package writes lives under it. */
export function keyspace(namespace = 'default'): (...parts: string[]) => string {
  const prefix = `praxem:${namespace}`
  return (...parts) => [prefix, ...parts].join(':')
}
