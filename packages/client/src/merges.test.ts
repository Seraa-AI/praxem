import { describe, expect, it } from 'vitest'
import type { ServerFrame } from '@praxem/protocol'
import { createClient } from './client'
import type { ActionResponse, HttpTransport, RealtimeStatus, RealtimeTransport } from './transport'

const connection = (id: string, version = 1) => ({ id, account: `${id}@firm.test`, version })
const entry = (id: string, version = 1) => ({
  resource: { type: 'connection', id },
  data: connection(id, version),
  version,
})
const envelope = (id: string, version = 1) => ({
  type: 'connection',
  id,
  version,
  data: connection(id, version),
})

function never(): never {
  throw new Error('unreachable')
}

/** HTTP whose responses the test releases, counting every call. */
function scriptedHttp() {
  const calls: Array<{ action: string; release: (response: ActionResponse) => void }> = []
  const http: HttpTransport = {
    call: (action) =>
      new Promise((resolve) => {
        calls.push({ action, release: resolve })
      }),
    discover: async () => ({ items: [] }),
  }
  const last = () => calls.at(-1) ?? never()
  return { http, calls, last }
}

/** A socket the test pushes frames into. */
function pushableRealtime() {
  const handlers = new Set<(frame: ServerFrame) => void>()
  const transport: RealtimeTransport = {
    status: 'open' satisfies RealtimeStatus,
    send: () => {},
    onFrame: (handler) => {
      handlers.add(handler)
      return () => void handlers.delete(handler)
    },
    onStatus: () => () => {},
    connect: () => {},
    close: () => {},
  }
  const push = (frame: ServerFrame) => {
    for (const handler of handlers) handler(frame)
  }
  return { transport, push }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/** A client holding `connections` as a list of one, read and fresh. */
async function holding(options: { paginated?: boolean } = {}) {
  const { http, calls, last } = scriptedHttp()
  const { transport, push } = pushableRealtime()
  const client = createClient({ http, realtime: transport })
  const connections = client.collection<ReturnType<typeof connection>>('connections', {
    action: 'integrations.connections',
    ...(options.paginated ? { paginated: true } : {}),
  })
  const read = connections.refetch()
  last().release({
    data: options.paginated ? { items: [connection('c1')], nextCursor: 'p2' } : [connection('c1')],
    resources: [envelope('c1')],
  })
  await read
  return { client, connections, calls, last, push }
}

const ids = (list: Array<{ id: string }> | undefined) => list?.map((item) => item.id)

describe('collection merges', () => {
  it('appends an entry that joined, without reading the list again', async () => {
    const { connections, calls, push } = await holding()

    push({ t: 'collection.changed', collection: 'connections', added: [entry('c2')] })

    expect(ids(connections.get())).toEqual(['c1', 'c2'])
    expect(connections.isStale()).toBe(false)
    expect(calls).toHaveLength(1)
  })

  it("applies an action's own reported entries, so its return value updates the list", async () => {
    const { client, connections, calls, last } = await holding()

    const record = client.actions['integrations.record'] ?? never()
    const recording = record({ state: 's' })
    last().release({
      data: connection('c2'),
      changes: [
        { kind: 'updated', resource: { type: 'connection', id: 'c2' }, data: connection('c2') },
        { kind: 'collection', collection: 'connections', added: [entry('c2')] },
      ],
    })
    await recording

    expect(ids(connections.get())).toEqual(['c1', 'c2'])
    expect(calls).toHaveLength(2)
  })

  it('removes an entry that left, and does not duplicate one already held', async () => {
    const { connections, push } = await holding()
    push({ t: 'collection.changed', collection: 'connections', added: [entry('c1'), entry('c2')] })
    push({ t: 'collection.changed', collection: 'connections', removed: [entry('c1').resource] })

    expect(ids(connections.get())).toEqual(['c2'])
  })

  it('keeps an entry older than the record already held', async () => {
    const { client, push } = await holding()
    client.cache.writeEntity({ type: 'connection', id: 'c1' }, connection('c1', 3), 3)

    push({ t: 'collection.changed', collection: 'connections', added: [entry('c1', 2)] })

    expect(client.cache.versionOf({ type: 'connection', id: 'c1' })).toBe(3)
  })

  it('leaves a list nobody has read to its first read, but keeps the record', async () => {
    const { http } = scriptedHttp()
    const { transport, push } = pushableRealtime()
    const client = createClient({ http, realtime: transport })
    const unread = client.collection('unread', { action: 'integrations.connections' })

    push({ t: 'collection.changed', collection: 'unread', added: [entry('c9')] })

    expect(unread.get()).toBeUndefined()
    expect(client.cache.getEntity({ type: 'connection', id: 'c9' })).toEqual(connection('c9'))
  })

  it('reads again rather than guessing where an entry goes past an unread page', async () => {
    const { connections, push } = await holding({ paginated: true })

    push({ t: 'collection.changed', collection: 'connections', removed: [entry('c1').resource] })
    expect(ids(connections.get())).toEqual([])
    expect(connections.isStale()).toBe(false)

    push({ t: 'collection.changed', collection: 'connections', added: [entry('c2')] })
    expect(connections.isStale()).toBe(true)
  })

  it('reads again when the list is already owed a read', async () => {
    const { connections, push } = await holding()
    push({ t: 'collection.invalidated', collection: 'connections' })
    push({ t: 'collection.changed', collection: 'connections', added: [entry('c2')] })

    expect(connections.isStale()).toBe(true)
    expect(ids(connections.get())).toEqual(['c1'])
  })

  it('does not let a read that left before the change put the old membership back', async () => {
    const { connections, last, push } = await holding()

    const reread = connections.refetch()
    const before = last()
    push({ t: 'collection.changed', collection: 'connections', added: [entry('c2')] })
    before.release({ data: [connection('c1')], resources: [envelope('c1')] })
    await reread
    await settle()

    expect(ids(connections.get())).toEqual(['c1', 'c2'])
  })
})
