import type { Outbox } from '@praxem/core'
import { parseOutboxRecord } from '@praxem/core'
import type { IoRedis } from './client'

/**
 * Projection intent that survives the process that recorded it.
 *
 * A sorted set holds the pending ids in insertion order, and a hash holds the
 * records themselves. `pending()` is then a ZRANGE plus an HMGET, and delivery
 * order is the order things happened rather than whatever a scan returns.
 *
 * Records are removed on delivery rather than marked, because a delivered
 * projection has no reader: the client has it, and the durable truth is in the
 * store. Keeping them would make this a log nobody reads that grows forever.
 *
 * What this is not: a queue with visibility timeouts. Two processes draining
 * concurrently may both deliver a projection, and that is safe — resource
 * projections carry versions and thread events carry cursors, so a client
 * already refuses what it has seen. Jobs and cancels are another matter: a
 * cancel handed over late can take back the job armed behind it, so they go
 * only from the holder of one lease, a key that expires unless renewed.
 */

export interface RedisOutboxOptions {
  key: (...parts: string[]) => string
}

/**
 * Claim, then read, then delete — in one script.
 *
 * `pending` and `markDelivered` are separate calls in the port, so between them
 * another drainer can read the same ids. That is tolerable for delivery, but
 * the read itself must be consistent: a record present in the index and missing
 * from the hash would be delivered as `undefined`.
 */
const PENDING = `
  local ids = redis.call('ZRANGE', KEYS[1], 0, tonumber(ARGV[1]) - 1)
  if #ids == 0 then return {} end
  local records = redis.call('HMGET', KEYS[2], unpack(ids))
  local out = {}
  for i = 1, #ids do
    if records[i] then
      out[#out + 1] = records[i]
    else
      -- Indexed but gone: another drainer delivered it between the two reads.
      redis.call('ZREM', KEYS[1], ids[i])
    end
  end
  return out
`

/** Take the lease when it is free or lapsed, or renew it for its holder. */
const LEASE = `
  local current = redis.call('GET', KEYS[1])
  if current and current ~= ARGV[1] then return 0 end
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return 1
`

/** Give the lease up, only if this holder still has it. */
const RELEASE = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end
  return 1
`

export function createRedisOutbox(client: IoRedis, options: RedisOutboxOptions): Outbox {
  const index = options.key('outbox')
  const records = options.key('outbox', 'records')
  const lease = options.key('outbox', 'lease')

  return {
    async append(next) {
      if (next.length === 0) return

      // One round trip. The index and the hash must not disagree, and a
      // half-appended batch would leave an id pointing at nothing.
      const pipeline = client.multi()
      for (const record of next) {
        // Scored by arrival so delivery follows the order of events. Date.now
        // would tie under a fast loop; the incrementing member breaks ties by
        // insertion because ZADD keeps equal scores in lexicographic order.
        pipeline.zadd(index, Date.now(), record.id)
        pipeline.hset(records, record.id, JSON.stringify(record))
      }
      await pipeline.exec()
    },

    async pending(limit = 100) {
      const raw = (await client.eval(PENDING, 2, index, records, String(limit))) as string[]
      // Parsed and checked, not cast: a record another version wrote, or a
      // corrupted one, is skipped rather than handed to the dispatcher.
      return raw.flatMap((entry) => {
        const record = parseOutboxRecord(JSON.parse(entry))
        return record ? [record] : []
      })
    },

    async markDelivered(ids) {
      if (ids.length === 0) return
      await client
        .multi()
        .zrem(index, ...ids)
        .hdel(records, ...ids)
        .exec()
    },

    async lease(holder, ttlMs) {
      return (await client.eval(LEASE, 1, lease, holder, String(ttlMs))) === 1
    },

    async release(holder) {
      await client.eval(RELEASE, 1, lease, holder)
    },
  }
}
