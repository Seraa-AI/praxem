import Redis, { type RedisOptions } from 'ioredis'

/**
 * Any ioredis-compatible client. Structural on purpose: an application that
 * already has a configured client — with its own TLS, sentinel or cluster
 * setup — should hand that one over rather than describe it again here.
 */
export type RedisClient = Redis

export interface Connection {
  client: RedisClient
  /**
   * Resolves when the client can accept commands.
   *
   * Needed because the offline queue is off: a command issued before the
   * connection is up fails rather than waiting, which is right for a running
   * system and wrong for the first moment of one. `Storage.start()` awaits this
   * so nothing runs before Redis is reachable — and a Redis that is not
   * reachable fails the boot rather than the first request.
   */
  ready: () => Promise<void>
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
  /** Passed through when a URL is given. Ignored for a client you supply. */
  redisOptions?: RedisOptions
}

export function connect(source: string | RedisClient, options: ConnectionOptions = {}): Connection {
  if (typeof source !== 'string') {
    return { client: source, owned: false, ready: () => ready(source) }
  }

  const client = new Redis(source, {
    // Fail an operation rather than queue it forever. The alternative is a
    // thread write that never resolves and a request that never answers,
    // which reads as a hang rather than as a broken Redis.
    enableOfflineQueue: false,
    maxRetriesPerRequest: 2,
    ...options.redisOptions,
  })

  return { client, owned: true, ready: () => ready(client) }
}

function ready(client: RedisClient): Promise<void> {
  if (client.status === 'ready') return Promise.resolve()

  return new Promise((resolve, reject) => {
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

/** `noda:{namespace}:` — every key this package writes lives under it. */
export function keyspace(namespace = 'default'): (...parts: string[]) => string {
  const prefix = `noda:${namespace}`
  return (...parts) => [prefix, ...parts].join(':')
}
