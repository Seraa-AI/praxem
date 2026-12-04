import type { IdempotencyStore } from '@praxem/core'
import type { IoRedis } from './client'

/**
 * The idempotency store, with its lease and its fence, in Redis.
 *
 * Every operation here is a compare-and-set script rather than a read followed
 * by a write. That is not caution, it is the whole point: read-then-write on a
 * distributed lease is a double-execution bug. Two workers read "no claim", both
 * write one, and both run an action whose caller believes it was deduplicated.
 *
 * The claim is a hash rather than a string so the fingerprint, the token and
 * the outcome live under one key and expire together. A fingerprint that
 * outlived its result would report a mismatch for a request that had already
 * succeeded.
 */

export interface RedisIdempotencyOptions {
  key: (...parts: string[]) => string
  /** How long a completed result is remembered. */
  ttlMs?: number
  newToken?: () => string
}

/**
 * Claim, or say what happened to the key.
 *
 * Four outcomes, decided inside Redis because deciding them outside means
 * reading state that another attempt can change before the write lands.
 */
const BEGIN = `
  local claim = redis.call('HGETALL', KEYS[1])
  if #claim == 0 then
    redis.call('HSET', KEYS[1], 'fingerprint', ARGV[1], 'token', ARGV[2], 'done', '0')
    redis.call('PEXPIRE', KEYS[1], ARGV[3])
    return {'fresh', ARGV[2]}
  end

  local fields = {}
  for i = 1, #claim, 2 do fields[claim[i]] = claim[i + 1] end

  -- Checked first: serving a stored result for a different request is worse
  -- than refusing, and running it is worse still.
  if fields['fingerprint'] ~= ARGV[1] then return {'mismatch'} end
  if fields['done'] == '1' then return {'done', fields['result']} end

  -- Unfinished and unexpired: somebody else is running it. The key's own TTL is
  -- the lease, so its remaining life answers this without a stored timestamp.
  local ttl = redis.call('PTTL', KEYS[1])
  if ttl > 0 then return {'in_flight'} end

  -- The lease lapsed, so the holder is presumed dead. A new token means the old
  -- one can no longer complete over this one, which it may still try to do.
  redis.call('HSET', KEYS[1], 'token', ARGV[2])
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
  return {'fresh', ARGV[2]}
`

/** Record the outcome, but only if this attempt still holds the claim. */
const COMPLETE = `
  local claim = redis.call('HMGET', KEYS[1], 'token', 'done')
  if claim[1] ~= ARGV[1] then return 0 end
  -- A response can be lost after Redis stores the result. A retry by the same
  -- owner succeeds without replacing the first accepted outcome.
  if claim[2] == '1' then return 1 end
  redis.call('HSET', KEYS[1], 'done', '1', 'result', ARGV[2])
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
  return 1
`

/** Extend only the unfinished claim still owned by this exact attempt. */
const RENEW = `
  local claim = redis.call('HMGET', KEYS[1], 'token', 'done')
  if claim[1] ~= ARGV[1] then return 0 end
  if claim[2] ~= '0' then return 0 end
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
`

/** Forget this attempt's claim, finished or not — its outcome did not commit. Never another attempt's. */
const RELEASE = `
  local token = redis.call('HGET', KEYS[1], 'token')
  if token ~= ARGV[1] then return 0 end
  -- Completed or not: the attempt's outcome did not commit (see release).
  redis.call('DEL', KEYS[1])
  return 1
`

export function createRedisIdempotencyStore(
  client: IoRedis,
  options: RedisIdempotencyOptions,
): IdempotencyStore {
  const ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000
  let counter = 0
  const newToken = options.newToken ?? (() => `att_${Date.now()}_${++counter}`)
  const keyFor = (key: string) => options.key('idem', key)

  return {
    async begin(key, { fingerprint, leaseMs }) {
      const [status, value] = (await client.eval(
        BEGIN,
        1,
        keyFor(key),
        fingerprint,
        newToken(),
        String(leaseMs),
      )) as [string, string | undefined]

      if (status === 'fresh') return { status: 'fresh', token: value! }
      if (status === 'mismatch') return { status: 'mismatch' }
      if (status === 'in_flight') return { status: 'in_flight' }
      return { status: 'done', result: value === undefined ? undefined : JSON.parse(value) }
    },

    async complete(key, { token, result }) {
      const accepted = await client.eval(
        COMPLETE,
        1,
        keyFor(key),
        token,
        JSON.stringify(result ?? null),
        String(ttlMs),
      )
      return accepted === 1
    },

    async renew(key, token, leaseMs) {
      const renewed = await client.eval(RENEW, 1, keyFor(key), token, String(leaseMs))
      return renewed === 1
    },

    async release(key, token) {
      await client.eval(RELEASE, 1, keyFor(key), token)
    },
  }
}
