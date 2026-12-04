import { describe, expect, it } from 'vitest'
import type { ClientFrame, ServerFrame } from '@praxem/protocol'
import { NormalizedCache } from './cache'
import { createClient } from './client'
import { TopicManager } from './transport'
import type { ActionResponse, HttpTransport, RealtimeStatus, RealtimeTransport } from './transport'

const ref = { type: 'todo', id: '1' }
const todo = (title: string) => ({ id: '1', title })

describe('version guard', () => {
  it('refuses an unversioned write over a versioned record, and keeps the version', () => {
    const cache = new NormalizedCache()
    cache.writeEntity(ref, todo('v2'), 2)
    cache.writeEntity(ref, todo('unordered'))

    expect(cache.getEntity(ref)).toEqual(todo('v2'))
    expect(cache.versionOf(ref)).toBe(2)
    // Before the fix, the version was erased here and this straggler won.
    cache.writeEntity(ref, todo('v1'), 1)
    expect(cache.getEntity(ref)).toEqual(todo('v2'))
  })

  it('takes an unversioned read that repairs a stale record, keeping the old version as a floor', () => {
    const cache = new NormalizedCache()
    cache.writeEntity(ref, todo('v2'), 2)
    cache.invalidateEntity(ref)
    cache.writeEntity(ref, todo('reread'))

    expect(cache.getEntity(ref)).toEqual(todo('reread'))
    expect(cache.isStale(ref)).toBe(false)
    expect(cache.versionOf(ref)).toBe(2)
    cache.writeEntity(ref, todo('v1'), 1)
    expect(cache.getEntity(ref)).toEqual(todo('reread'))
  })

  it('lets a stale record be repaired by a read at the version it already had', () => {
    // A failed mutation rolls back, so the read that answers its invalidation
    // returns the same version. Refusing it left the record stale for good.
    const cache = new NormalizedCache()
    cache.writeEntity(ref, todo('v3'), 3)
    cache.invalidateEntity(ref)
    cache.writeEntity(ref, todo('v3'), 3)

    expect(cache.isStale(ref)).toBe(false)
  })

  it('still refuses a duplicate of the current version when nothing is owed', () => {
    const cache = new NormalizedCache()
    let notified = 0
    cache.writeEntity(ref, todo('v3'), 3)
    cache.onEntity(ref, () => notified++)
    cache.writeEntity(ref, todo('other v3'), 3)

    expect(cache.getEntity(ref)).toEqual(todo('v3'))
    expect(notified).toBe(0)
  })
})

/** A socket whose open and close the test drives. */
function fakeRealtime() {
  const sent: ClientFrame[] = []
  const statusHandlers = new Set<(status: RealtimeStatus) => void>()
  let status: RealtimeStatus = 'idle'
  const setStatus = (next: RealtimeStatus) => {
    status = next
    for (const handler of statusHandlers) handler(next)
  }
  const transport: RealtimeTransport = {
    get status() {
      return status
    },
    send: (frame) => {
      sent.push(frame)
    },
    onFrame: (_handler: (frame: ServerFrame) => void) => () => {},
    onStatus: (handler) => {
      statusHandlers.add(handler)
      return () => statusHandlers.delete(handler)
    },
    connect: () => {
      if (status !== 'open') status = 'connecting'
    },
    close: () => setStatus('closed'),
  }
  return { transport, sent, open: () => setStatus('open'), drop: () => setStatus('closed') }
}

describe('topic membership across reconnects', () => {
  it('joins once when a topic is joined while the socket is down', () => {
    const socket = fakeRealtime()
    const topics = new TopicManager(socket.transport)
    socket.transport.onStatus((status) => status === 'open' && topics.rejoinAll())

    topics.join('resource/todo/1')
    socket.open()

    expect(socket.sent).toEqual([{ t: 'topic.join', topic: 'resource/todo/1' }])
  })

  it('rejoins live memberships after a drop, and nothing that was left while down', () => {
    const socket = fakeRealtime()
    const topics = new TopicManager(socket.transport)
    socket.transport.onStatus((status) => status === 'open' && topics.rejoinAll())
    socket.open()

    topics.join('a')
    const leaveB = topics.join('b')
    socket.drop()
    leaveB()
    socket.sent.length = 0
    socket.open()

    expect(socket.sent).toEqual([{ t: 'topic.join', topic: 'a' }])
  })
})

describe('collection reads', () => {
  function countingHttp() {
    let calls = 0
    let release!: (response: ActionResponse) => void
    const http: HttpTransport = {
      call: () => {
        calls++
        return new Promise((resolve) => {
          release = resolve
        })
      },
      discover: async () => ({ items: [] }),
    }
    return { http, calls: () => calls, release: (response: ActionResponse) => release(response) }
  }

  it('shares one in-flight read between every handle for a collection', async () => {
    const http = countingHttp()
    const client = createClient({ http: http.http })
    const source = { action: 'todos.list', type: 'todo' }

    const first = client.collection('todos', source).refetch()
    const second = client.collection('todos', source).refetch()
    expect(http.calls()).toBe(1)

    http.release({ data: [todo('a')] })
    await expect(Promise.all([first, second])).resolves.toEqual([[todo('a')], [todo('a')]])

    // Settled reads are not cached: the next refetch goes to the server.
    void client.collection('todos', source).refetch()
    expect(http.calls()).toBe(2)
  })
})
