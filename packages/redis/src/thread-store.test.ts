import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { compareCursors } from '@praxem/protocol'
import { connect, keyspace, type IoRedis } from './client'
import { createRedisThreadStore } from './thread-store'

/**
 * Against a real Redis, because every interesting property here is a property
 * of Redis: whether a range is exclusive, whether an explicit stream id is
 * accepted, whether a script is atomic. A fake would assert my beliefs about
 * those rather than the behaviour.
 */
const url = process.env.PRAXEM_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379'

let client: IoRedis
let reachable = false

beforeAll(async () => {
  try {
    const connection = connect(url)
    client = connection.client
    await connection.ready()
    await client.ping()
    reachable = true
  } catch {
    reachable = false
  }
})

afterEach(async () => {
  if (reachable) {
    const keys = await client.keys('praxem:test_thread_store:*')
    if (keys.length > 0) await client.del(...keys)
  }
})

afterAll(async () => {
  if (client) await client.quit().catch(() => {})
})

const store = () => createRedisThreadStore(client, { key: keyspace('test_thread_store') })

describe.runIf(process.env.PRAXEM_SKIP_REDIS !== '1')('redis thread store', () => {
  it('round-trips a thread record', async () => {
    const threads = store()
    const created = await threads.create({
      id: 'thread_1',
      orgId: 'org_1',
      definitionId: 'todos.conversation',
    })

    expect(created.createdAt).toBeTruthy()
    expect(await threads.get('thread_1')).toMatchObject({
      id: 'thread_1',
      orgId: 'org_1',
      definitionId: 'todos.conversation',
    })
    expect(await threads.get('thread_missing')).toBeNull()
  })

  it('issues cursors a client can compare', async () => {
    const threads = store()
    const cursors: string[] = []
    for (let i = 0; i < 12; i++) {
      cursors.push(
        await threads.append('thread_2', { type: 'message.completed', messageId: `msg_${i}` }),
      )
    }

    // Plain integers, ascending — not `1712345678901-0`, which is what makes
    // them safe for the client reducer to order.
    expect(cursors[0]).toBe('1')
    expect(cursors[11]).toBe('12')
    expect(() => compareCursors(cursors[10]!, cursors[11]!)).not.toThrow()
    expect(compareCursors(cursors[8]!, cursors[11]!)).toBeLessThan(0)
  })

  it('replays from a cursor without re-sending it', async () => {
    const threads = store()
    for (let i = 0; i < 5; i++) {
      await threads.append('thread_3', { type: 'message.completed', messageId: `msg_${i}` })
    }

    const all = await threads.readFrom('thread_3')
    expect(all).toHaveLength(5)
    expect(all.map((entry) => entry.cursor)).toEqual(['1', '2', '3', '4', '5'])

    // Exclusive: resuming from 2 gets 3 onwards, not 2 again.
    const after = await threads.readFrom('thread_3', '2')
    expect(after.map((entry) => entry.cursor)).toEqual(['3', '4', '5'])
    expect(after[0]?.event).toMatchObject({ messageId: 'msg_2' })
  })

  it('reads a page at a time, from a cursor', async () => {
    const threads = store()
    for (let i = 0; i < 5; i++) {
      await threads.append('thread_page', { type: 'message.completed', messageId: `msg_${i}` })
    }

    expect((await threads.readFrom('thread_page', undefined, 2)).map((e) => e.cursor)).toEqual([
      '1',
      '2',
    ])
    expect((await threads.readFrom('thread_page', '2', 2)).map((e) => e.cursor)).toEqual(['3', '4'])
    expect((await threads.readFrom('thread_page', '4', 2)).map((e) => e.cursor)).toEqual(['5'])
  })

  it('answers resume without reading the log', async () => {
    const threads = store()
    expect(await threads.describeResume('thread_empty')).toEqual({
      hasEvents: false,
      cursorFound: true,
    })

    await threads.append('thread_4', { type: 'message.completed', messageId: 'msg_0' })
    await threads.append('thread_4', { type: 'message.completed', messageId: 'msg_1' })

    expect(await threads.describeResume('thread_4', '1')).toEqual({
      hasEvents: true,
      cursorFound: true,
    })
    // A position the log no longer holds — the case that must not be resumed
    // from, because a wrong offset is worse than re-sending everything.
    expect(await threads.describeResume('thread_4', '99')).toEqual({
      hasEvents: true,
      cursorFound: false,
    })
  })

  it('keeps sequences unique under concurrent appends', async () => {
    const threads = store()
    const cursors = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        threads.append('thread_5', { type: 'message.completed', messageId: `msg_${i}` }),
      ),
    )

    // The reason append is one script: two writers incrementing and appending
    // separately can claim the same id, and then two events share a cursor and
    // a resume skips one.
    expect(new Set(cursors).size).toBe(50)
    expect(await threads.readFrom('thread_5')).toHaveLength(50)
  })

  it('preserves the event payload verbatim', async () => {
    const threads = store()
    const event = {
      type: 'message.part' as const,
      messageId: 'msg_1',
      part: { id: 'part_1', name: 'todos.progress', data: { progress: 0.5, message: 'Halfway' } },
    }
    await threads.append('thread_6', event)

    const [entry] = await threads.readFrom('thread_6')
    expect(entry?.event).toEqual(event)
  })

  it('advances cancellation generations atomically', async () => {
    const threads = store()
    await threads.create({ id: 'thread_cancel', orgId: 'org_1' })

    expect(await threads.cancellationVersion('thread_cancel')).toBe(0)
    const versions = await Promise.all(
      Array.from({ length: 20 }, () => threads.requestCancellation('thread_cancel')),
    )

    expect(new Set(versions).size).toBe(20)
    expect(await threads.cancellationVersion('thread_cancel')).toBe(20)
  })
})

describe.runIf(process.env.PRAXEM_SKIP_REDIS !== '1')('redis turn lease', () => {
  const store = () => createRedisThreadStore(client, { key: keyspace('test_thread_store') })

  it('gives the turn to exactly one of many racing processes', async () => {
    const threads = store()
    const taken = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        threads.acquireTurn('thread_race', { holder: `worker_${i}`, leaseMs: 5_000 }),
      ),
    )

    // Read-then-write here is the double-execution bug: two workers both see
    // no lease, both take one, and one thread runs two turns.
    expect(taken.filter(Boolean)).toHaveLength(1)
  })

  it('lets a holder extend its own lease and nobody else theirs', async () => {
    const threads = store()
    const mine = await threads.acquireTurn('thread_hold', { holder: 'mine', leaseMs: 5_000 })

    expect(mine).toBeDefined()
    expect(await threads.renewTurn('thread_hold', mine!, 5_000)).toBe(true)
    expect(
      await threads.renewTurn('thread_hold', { holder: 'theirs', fence: mine!.fence }, 5_000),
    ).toBe(false)
  })

  it('frees a lease whose holder stopped renewing', async () => {
    const threads = store()
    await threads.acquireTurn('thread_lapsed', { holder: 'gone', leaseMs: 60 })
    expect(
      await threads.acquireTurn('thread_lapsed', { holder: 'next', leaseMs: 60 }),
    ).toBeUndefined()

    // Expiry is the key's own lifetime, so a process that dies releases the
    // thread without anyone having to decide that it died.
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(
      await threads.acquireTurn('thread_lapsed', { holder: 'next', leaseMs: 5_000 }),
    ).toMatchObject({ holder: 'next' })
  })

  it('refuses to release a lease that was taken over', async () => {
    const threads = store()
    const first = await threads.acquireTurn('thread_fenced', { holder: 'first', leaseMs: 60 })
    await new Promise((resolve) => setTimeout(resolve, 120))
    await threads.acquireTurn('thread_fenced', { holder: 'second', leaseMs: 5_000 })

    // The first may still be alive and slow. Releasing here would hand the
    // thread away while its successor is running a turn in it.
    await threads.releaseTurn('thread_fenced', first!)
    expect(
      await threads.acquireTurn('thread_fenced', { holder: 'third', leaseMs: 5_000 }),
    ).toBeUndefined()
  })

  it('rejects transcript writes from a holder whose lease was superseded', async () => {
    const threads = store()
    const first = await threads.acquireTurn('thread_stale_write', {
      holder: 'first',
      leaseMs: 60,
    })
    await new Promise((resolve) => setTimeout(resolve, 120))
    const second = await threads.acquireTurn('thread_stale_write', {
      holder: 'second',
      leaseMs: 5_000,
    })

    await expect(
      threads.append(
        'thread_stale_write',
        { type: 'message.completed', messageId: 'stale' },
        first!,
      ),
    ).rejects.toThrow(/STALE_TURN_LEASE/)
    await expect(
      threads.append(
        'thread_stale_write',
        { type: 'message.completed', messageId: 'current' },
        second!,
      ),
    ).resolves.toBe('1')
  })
})
