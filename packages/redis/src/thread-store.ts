import type { Cursor, ThreadEvent } from '@praxem/protocol'
import { spreadIf } from '@praxem/core'
import type { ResumeFacts, Thread, ThreadStore } from '@praxem/core'
import type { IoRedis } from './client'

/**
 * The thread log on a Redis Stream.
 *
 * The design decision worth stating: **the cursor is the stream id**. A
 * sequence counter is incremented and used as the id's first component, so
 * `XADD key 41-0` produces cursor `41`. That is what lets a cursor stay a
 * monotonic integer the client can compare — see `compareCursors` — while
 * still being an id Redis can range from directly.
 *
 * The alternative was a `seq -> streamId` hash beside the stream, which is what
 * the production system this borrows from does. It needs one more key, one more
 * write per event, and a second thing that can be trimmed out of step with the
 * first. Making the sequence *be* the id removes all three, and costs only the
 * timestamp component of a native id, which nothing here reads.
 *
 * Redis enforces the rest: `XADD` rejects an id that is not greater than the
 * last, so a counter that somehow went backwards fails loudly instead of
 * writing an event that can never be resumed past.
 */

/**
 * Sequence and append in one step.
 *
 * A script rather than two calls because the counter and the stream have to
 * agree: incrementing and then failing to append burns a sequence number, and
 * appending under a number claimed by someone else is worse — two events would
 * share a cursor and a resume would skip one of them.
 */
const APPEND = `
  if ARGV[3] ~= '' and redis.call('GET', KEYS[3]) ~= ARGV[3] then
    return redis.error_reply('STALE_TURN_LEASE')
  end
  local seq = redis.call('INCR', KEYS[1])
  redis.call('XADD', KEYS[2], seq .. '-0', 'event', ARGV[1])
  if tonumber(ARGV[2]) > 0 then
    redis.call('EXPIRE', KEYS[1], ARGV[2])
    redis.call('EXPIRE', KEYS[2], ARGV[2])
  end
  return seq
`

const ACQUIRE = `
  local current = redis.call('GET', KEYS[1])
  if current then
    local separator = string.find(current, ':')
    if separator and string.sub(current, separator + 1) == ARGV[1] then
      redis.call('PEXPIRE', KEYS[1], ARGV[2])
      return tonumber(string.sub(current, 1, separator - 1))
    end
    return 0
  end
  local fence = redis.call('INCR', KEYS[2])
  redis.call('PSETEX', KEYS[1], ARGV[2], fence .. ':' .. ARGV[1])
  return fence
`

/**
 * Renew only if we still hold it, and release only if we still hold it.
 *
 * Compare-and-set rather than read-then-write, for the reason the idempotency
 * store gives: reading "the lease is mine" and then extending it lets a holder
 * whose lease lapsed in between overwrite the successor that legitimately took
 * it, and then two processes run one thread each believing it is the one.
 */
const RENEW = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
`

const RELEASE = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  redis.call('DEL', KEYS[1])
  return 1
`

export interface RedisThreadStoreOptions {
  key: (...parts: string[]) => string
  /**
   * How long a thread's log lives after its last write. Zero keeps it forever.
   *
   * A thread log is a transcript people come back to, so this is deliberately
   * long rather than a cache TTL — and it refreshes on write, so an active
   * conversation never expires underneath itself.
   */
  ttlSeconds?: number
}

export function createRedisThreadStore(
  client: IoRedis,
  options: RedisThreadStoreOptions,
): ThreadStore {
  const { key } = options
  const ttl = String(options.ttlSeconds ?? 0)

  const meta = (threadId: string) => key('thread', threadId)
  const seq = (threadId: string) => key('thread', threadId, 'seq')
  const log = (threadId: string) => key('thread', threadId, 'log')
  const turn = (threadId: string) => key('thread', threadId, 'turn')
  const turnFence = (threadId: string) => key('thread', threadId, 'turn', 'fence')

  return {
    async create(thread) {
      const created: Thread = { ...thread, createdAt: new Date().toISOString() }
      const fields: Record<string, string> = {
        id: created.id,
        orgId: created.orgId,
        createdAt: created.createdAt,
        ...spreadIf('definitionId', created.definitionId),
        ...spreadIf('title', created.title),
      }

      await client.hset(meta(created.id), fields)
      if (options.ttlSeconds) await client.expire(meta(created.id), options.ttlSeconds)
      return created
    },

    async get(threadId) {
      const fields = await client.hgetall(meta(threadId))
      if (!fields || Object.keys(fields).length === 0) return null

      return {
        id: fields.id!,
        orgId: fields.orgId!,
        createdAt: fields.createdAt!,
        ...spreadIf('definitionId', fields.definitionId),
        ...spreadIf('title', fields.title),
      }
    },

    async append(threadId, event, lease) {
      const sequence = (await client.eval(
        APPEND,
        3,
        seq(threadId),
        log(threadId),
        turn(threadId),
        JSON.stringify(event),
        ttl,
        lease ? encodeLease(lease) : '',
      )) as number

      return String(sequence)
    },

    async readFrom(threadId, cursor, limit) {
      // `(` makes the range exclusive, so a client resuming from a cursor is
      // not re-sent the event it already applied.
      const from = cursor === undefined ? '-' : `(${cursor}-0`
      const entries =
        limit === undefined
          ? await client.xrange(log(threadId), from, '+')
          : await client.xrange(log(threadId), from, '+', 'COUNT', limit)

      return entries.map(([id, fields]) => ({
        cursor: cursorOf(id),
        event: JSON.parse(valueOf(fields, 'event')) as ThreadEvent,
      }))
    },

    async describeResume(threadId, cursor): Promise<ResumeFacts> {
      const length = await client.xlen(log(threadId))
      if (cursor === undefined) return { hasEvents: length > 0, cursorFound: true }

      // One entry, at exactly that id. Cheaper than reading the log to find out
      // whether a position still exists, which is the whole reason this method
      // is separate from `readFrom`.
      const found = await client.xrange(log(threadId), `${cursor}-0`, `${cursor}-0`, 'COUNT', 1)
      return { hasEvents: length > 0, cursorFound: found.length > 0 }
    },

    async acquireTurn(threadId, { holder, leaseMs }) {
      const fence = (await client.eval(
        ACQUIRE,
        2,
        turn(threadId),
        turnFence(threadId),
        holder,
        String(leaseMs),
      )) as number
      return fence === 0 ? undefined : { holder, fence }
    },

    async renewTurn(threadId, lease, leaseMs) {
      return (
        (await client.eval(RENEW, 1, turn(threadId), encodeLease(lease), String(leaseMs))) === 1
      )
    },

    async releaseTurn(threadId, lease) {
      await client.eval(RELEASE, 1, turn(threadId), encodeLease(lease))
    },

    async cancellationVersion(threadId) {
      const value = await client.hget(meta(threadId), 'cancellationVersion')
      return value === null ? 0 : Number(value)
    },

    async requestCancellation(threadId) {
      const version = await client.hincrby(meta(threadId), 'cancellationVersion', 1)
      if (options.ttlSeconds) await client.expire(meta(threadId), options.ttlSeconds)
      return version
    },
  }
}

function encodeLease(lease: { holder: string; fence: number }): string {
  return `${lease.fence}:${lease.holder}`
}

/** `41-0` -> `41`. The sequence is the part a cursor comparison understands. */
function cursorOf(streamId: string): Cursor {
  const dash = streamId.indexOf('-')
  return dash === -1 ? streamId : streamId.slice(0, dash)
}

function valueOf(fields: string[], name: string): string {
  const index = fields.indexOf(name)
  if (index === -1 || fields[index + 1] === undefined) {
    throw new Error(`Thread log entry has no "${name}" field`)
  }
  return fields[index + 1]!
}
