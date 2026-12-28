import { describe, expect, it } from 'vitest'
import type { ReadDependency } from '@praxem/core'
import type { ClientFrame, ServerFrame } from '@praxem/protocol'
import { createClient } from './client'
import type { ReadHandle, ReadState } from './index'
import { ActionCallError, httpTransport } from './transport'
import type { ActionResponse, HttpTransport, RealtimeStatus, RealtimeTransport } from './transport'

const entryType: ReadDependency = { topic: 'changes/entry/org_a', type: 'entry' }
const payees: ReadDependency = {
  topic: 'collection/project:p1:payees',
  collection: 'project:p1:payees',
}

function setup(
  options: { depends?: (call: number) => ReadDependency[]; status?: RealtimeStatus } = {},
) {
  const sent: ClientFrame[] = []
  const handlers = new Set<(frame: ServerFrame) => void>()
  const statusHandlers = new Set<(status: RealtimeStatus) => void>()
  let status: RealtimeStatus = options.status ?? 'open'
  const realtime: RealtimeTransport = {
    get status() {
      return status
    },
    send: (frame) => void sent.push(frame),
    onFrame: (handler) => {
      handlers.add(handler)
      return () => void handlers.delete(handler)
    },
    onStatus: (handler) => {
      statusHandlers.add(handler)
      return () => void statusHandlers.delete(handler)
    },
    connect: () => {},
    close: () => {},
  }
  let calls = 0
  /** Set to hold the next read open until it is released. */
  let gate: Promise<void> | undefined
  const http: HttpTransport = {
    call: async (): Promise<ActionResponse> => {
      calls += 1
      const call = calls
      await gate
      return { data: call * 100, depends: options.depends?.(call) ?? [entryType, payees] }
    },
    discover: async () => ({ items: [] }),
  }
  const client = createClient({ http, realtime })
  const push = (frame: ServerFrame) => {
    for (const handler of handlers) handler(frame)
  }
  /** Acknowledge the joins sent since the last call. */
  let acknowledged = 0
  const ready = () => {
    const unanswered = sent.slice(acknowledged)
    acknowledged = sent.length
    for (const frame of unanswered) {
      if (frame.t === 'topic.join') push({ t: 'topic.ready', topic: frame.topic })
    }
  }
  const hold = () => {
    let release = () => {}
    gate = new Promise((resolve) => {
      release = () => {
        gate = undefined
        resolve()
      }
    })
    return release
  }
  const setStatus = (next: RealtimeStatus) => {
    status = next
    for (const handler of statusHandlers) handler(next)
  }
  return { client, http, realtime, sent, push, ready, hold, setStatus, calls: () => calls }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Mounted, its dependencies joined and acknowledged, and its reads done. */
async function mounted(harness: ReturnType<typeof setup>) {
  const states: Array<ReadState<number>> = []
  const total = harness.client.read('ledger.total', { projectId: 'p1' })
  const stop = total.subscribe((state) => void states.push(state))
  await settle()
  harness.ready()
  await settle()
  return { total, stop, states }
}

describe('client.read', () => {
  it('shares one read between inputs that differ only in key order', async () => {
    const harness = setup()
    const first = harness.client.read('ledger.total', { projectId: 'p1', currency: 'KES' })
    const second = harness.client.read('ledger.total', { currency: 'KES', projectId: 'p1' })
    const stops = [first.subscribe(() => {}), second.subscribe(() => {})]
    await settle()
    expect(harness.calls()).toBe(1)
    expect(second.get()).toBe(first.get())
    for (const stop of stops) stop()
  })

  it('reports an input outside the value model as its error, and sends nothing', async () => {
    const harness = setup()
    const total = harness.client.read('ledger.total', { projectId: 'p1', rate: NaN })
    const heard: unknown[] = []
    const stop = total.subscribe((state) => void heard.push(state))
    await total.refetch()
    await settle()
    expect(harness.calls()).toBe(0)
    expect(harness.sent).toEqual([])
    expect(heard).toEqual([])
    expect(total.get()).toMatchObject({ data: undefined, isLoading: false, isRefreshing: false })
    const { error } = total.get()
    expect(error).toBeInstanceOf(ActionCallError)
    expect(error).toMatchObject({
      code: 'validation_failed',
      retryable: false,
      message: 'Input to "ledger.total": Unsupported value at rate: non-finite number NaN',
    })
    stop()
  })

  it('says it is loading, not refreshing, when it retries with no result showing', async () => {
    let fail = true
    const http: HttpTransport = {
      call: async () => {
        if (fail) throw new Error('unavailable')
        return { data: 7, depends: [entryType] }
      },
      discover: async () => ({ items: [] }),
    }
    const live = createClient({ http }).read('ledger.total', undefined)
    const states: Array<ReadState<unknown>> = []
    live.subscribe((state) => void states.push(state))
    await settle()
    expect(live.get()).toMatchObject({ data: undefined, isLoading: false })
    fail = false
    states.length = 0

    await live.refetch()

    // Nothing was ever shown, so the retry is a blank slate, not a refresh.
    expect(states.map((state) => [state.isLoading, state.isRefreshing])).toEqual([
      [true, false],
      [false, false],
    ])
  })

  it('says it is refreshing, not loading, while it reads again with a result showing', async () => {
    const harness = setup()
    const { total, states } = await mounted(harness)
    states.length = 0

    await total.refetch()

    // A result stayed on screen throughout: never back to a blank slate.
    expect(states.map((state) => [state.isLoading, state.isRefreshing])).toEqual([
      [false, true],
      [false, false],
    ])
  })

  it('joins what the read depends on, and reads once more after the join', async () => {
    const harness = setup()
    const { total } = await mounted(harness)

    expect(harness.sent).toEqual([
      { t: 'topic.join', topic: 'changes/entry/org_a' },
      { t: 'topic.join', topic: 'collection/project:p1:payees' },
    ])
    // The second read sees what changed between the first and the join.
    expect(harness.calls()).toBe(2)
    expect(total.get()).toEqual({
      data: 200,
      error: undefined,
      isLoading: false,
      isRefreshing: false,
    })
  })

  it('reads again when a record of a type it depends on changes', async () => {
    const harness = setup()
    const { total } = await mounted(harness)
    harness.push({ t: 'type.changed', type: 'entry' })
    await settle()

    expect(harness.calls()).toBe(3)
    expect(total.get().data).toBe(300)
  })

  it('reads again when a collection it depends on changes', async () => {
    const harness = setup()
    await mounted(harness)
    harness.push({ t: 'collection.invalidated', collection: 'project:p1:payees' })
    await settle()
    harness.push({ t: 'collection.changed', collection: 'project:p1:payees', removed: [] })
    await settle()

    expect(harness.calls()).toBe(4)
  })

  it('ignores changes to what it does not depend on', async () => {
    const harness = setup()
    await mounted(harness)
    harness.push({ t: 'type.changed', type: 'invoice' })
    harness.push({ t: 'collection.invalidated', collection: 'entry.list' })
    await settle()

    expect(harness.calls()).toBe(2)
  })

  it('reads once for changes that arrive together', async () => {
    const harness = setup()
    await mounted(harness)
    for (let i = 0; i < 5; i++) harness.push({ t: 'type.changed', type: 'entry' })
    await settle()

    expect(harness.calls()).toBe(3)
  })

  it('reads once more, not once each, for changes during a read', async () => {
    const harness = setup()
    await mounted(harness)
    const release = harness.hold()
    harness.push({ t: 'type.changed', type: 'entry' })
    await settle()
    for (let i = 0; i < 5; i++) harness.push({ t: 'type.changed', type: 'entry' })
    await settle()
    release()
    await settle()

    // The one in flight when they came, and one after it for all five.
    expect(harness.calls()).toBe(4)
  })

  it('shares one read between subscribers to the same action and input', async () => {
    const harness = setup()
    await mounted(harness)
    const again = harness.client.read('ledger.total', { projectId: 'p1' })
    again.subscribe(() => {})
    await settle()

    expect(harness.calls()).toBe(2)
    expect(again.get().data).toBe(200)
  })

  it('leaves what it no longer depends on', async () => {
    const harness = setup({ depends: (call) => (call === 1 ? [entryType, payees] : [entryType]) })
    await mounted(harness)

    expect(harness.sent).toContainEqual({ t: 'topic.leave', topic: 'collection/project:p1:payees' })
    harness.push({ t: 'collection.invalidated', collection: 'project:p1:payees' })
    await settle()
    expect(harness.calls()).toBe(2)
  })

  it('leaves everything once nobody is subscribed', async () => {
    const harness = setup()
    const { stop } = await mounted(harness)
    stop()
    harness.push({ t: 'type.changed', type: 'entry' })
    await settle()

    expect(harness.sent.filter((frame) => frame.t === 'topic.leave')).toHaveLength(2)
    expect(harness.calls()).toBe(2)
  })

  it('reads again when the socket comes back', async () => {
    const harness = setup()
    // The first open is the connection itself; only a later one missed anything.
    harness.setStatus('open')
    await mounted(harness)
    harness.setStatus('closed')
    harness.setStatus('open')
    harness.ready()
    await settle()

    // The rejoin is acknowledged: whatever changed while it was down is read.
    expect(harness.calls()).toBe(3)
  })

  it('reads once more when the socket opens after the first read', async () => {
    const harness = setup({ status: 'connecting' })
    const total: ReadHandle<unknown> = harness.client.read('ledger.total', { projectId: 'p1' })
    total.subscribe(() => {})
    await settle()
    expect(harness.calls()).toBe(1)
    expect(harness.sent).toEqual([])

    harness.setStatus('open')
    harness.ready()
    await settle()

    expect(harness.calls()).toBe(2)
  })

  it('drops its result and reads again as the next principal', async () => {
    const harness = setup()
    const { states } = await mounted(harness)
    harness.client.reset()
    await settle()

    expect(states).toContainEqual({
      data: undefined,
      error: undefined,
      isLoading: true,
      isRefreshing: false,
    })
    expect(harness.sent.filter((frame) => frame.t === 'topic.leave')).toHaveLength(2)
    expect(harness.calls()).toBe(3)
  })

  it('keeps its result when a dependency may not be watched, and stays put', async () => {
    const harness = setup()
    const total = harness.client.read('ledger.total', { projectId: 'p1' })
    total.subscribe(() => {})
    await settle()
    harness.push({ t: 'error', code: 'forbidden', message: 'no', topic: 'changes/entry/org_a' })
    harness.push({ t: 'topic.ready', topic: 'collection/project:p1:payees' })
    await settle()

    expect(total.get()).toMatchObject({ data: 200, isLoading: false })
  })

  it("reads again after this client's own write when there is no socket", async () => {
    let total = 0
    const http: HttpTransport = {
      call: async (action) => {
        if (action === 'ledger.add') {
          total += 5
          return {
            data: null,
            changes: [{ kind: 'updated', resource: { type: 'entry', id: 'e1' }, data: {} }],
          }
        }
        return { data: total, depends: [entryType] }
      },
      discover: async () => ({ items: [] }),
    }
    const client = createClient({ http })
    const live = client.read('ledger.total', undefined)
    live.subscribe(() => {})
    await settle()
    await client.actions['ledger.add']?.({})
    await settle()

    expect(live.get().data).toBe(5)
  })

  it('never shows a result read as the previous principal', async () => {
    const harness = setup()
    const { states } = await mounted(harness)
    const release = harness.hold()
    harness.push({ t: 'type.changed', type: 'entry' })
    await settle()
    harness.client.reset()
    release()
    await settle()

    // The third read left before the reset; its 300 belongs to the previous principal.
    expect(states.map((state) => state.data)).not.toContain(300)
    expect(states.at(-1)).toMatchObject({ data: 400, isLoading: false })
  })

  it('ignores a change to one key of a collection it depends on whole', async () => {
    const harness = setup()
    await mounted(harness)
    harness.push({ t: 'collection.invalidated', collection: 'project:p1:payees', key: 'k' })
    harness.push({ t: 'collection.changed', collection: 'project:p1:payees', key: 'k' })
    await settle()

    expect(harness.calls()).toBe(2)
  })

  it('keeps its last result when a read fails', async () => {
    let fail = false
    const http: HttpTransport = {
      call: async () => {
        if (fail) throw new Error('unavailable')
        return { data: 7, depends: [entryType] }
      },
      discover: async () => ({ items: [] }),
    }
    const client = createClient({ http })
    const live = client.read('ledger.total', undefined)
    live.subscribe(() => {})
    await settle()
    fail = true
    await live.refetch()

    expect(live.get()).toMatchObject({ data: 7, isLoading: false })
    expect(live.get().error).toBeInstanceOf(Error)
  })

  it('recovers on reconnect when its first read failed', async () => {
    let fail = true
    const harness = setup()
    const http: HttpTransport = {
      call: async () => {
        if (fail) throw new Error('offline')
        return { data: 9, depends: [entryType] }
      },
      discover: async () => ({ items: [] }),
    }
    const client = createClient({ http, realtime: harness.realtime })
    // The first open is the connection itself; the one after the drop is a reconnect.
    harness.setStatus('open')
    const live = client.read('ledger.total', undefined)
    live.subscribe(() => {})
    await settle()
    expect(live.get().error).toBeInstanceOf(Error)

    fail = false
    harness.setStatus('closed')
    harness.setStatus('open')
    await settle()

    expect(live.get()).toMatchObject({ data: 9, error: undefined })
  })

  it('reads once more when a topic it needs was already joined by another read', async () => {
    const harness = setup()
    await mounted(harness)
    const before = harness.calls()
    const other = harness.client.read('ledger.total', { projectId: 'p2' })
    other.subscribe(() => {})
    await settle()

    // No join is sent for a topic already held, so no acknowledgement will
    // come: a change during its first read is caught by reading once more.
    expect(harness.sent.filter((frame) => frame.t === 'topic.join')).toHaveLength(2)
    expect(harness.calls() - before).toBe(2)
  })

  it('sends nothing for a read closed before it started, as StrictMode does', async () => {
    const harness = setup()
    const total = harness.client.read('ledger.total', { projectId: 'p1' })
    total.subscribe(() => {})()
    total.subscribe(() => {})
    await settle()

    expect(harness.calls()).toBe(1)
  })

  it('reads again after its own failed write when there is no socket', async () => {
    let reads = 0
    const http: HttpTransport = {
      call: async (action) => {
        if (action === 'ledger.add') {
          // It wrote, then failed: the server says what may have stayed.
          throw new ActionCallError('conflict', 'changed underneath', {
            resources: [{ type: 'entry', id: 'e1' }],
            collections: [],
          })
        }
        reads += 1
        return { data: reads, depends: [entryType] }
      },
      discover: async () => ({ items: [] }),
    }
    const client = createClient({ http })
    const live = client.read('ledger.total', undefined)
    live.subscribe(() => {})
    await settle()
    await expect(client.actions['ledger.add']?.({})).rejects.toThrow('changed underneath')
    await settle()

    expect(reads).toBe(2)
  })

  it('reads again after its own write while its socket is not open', async () => {
    const harness = setup({ status: 'connecting' })
    let total = 0
    const http: HttpTransport = {
      call: async (action) => {
        if (action !== 'ledger.add') return { data: total, depends: [entryType] }
        total += 5
        return {
          data: null,
          changes: [{ kind: 'updated', resource: { type: 'entry', id: 'e1' }, data: {} }],
        }
      },
      discover: async () => ({ items: [] }),
    }
    const client = createClient({ http, realtime: harness.realtime })
    const live = client.read('ledger.total', undefined)
    live.subscribe(() => {})
    await settle()
    await client.actions['ledger.add']?.({})
    await settle()

    expect(live.get().data).toBe(5)
  })
})

describe('the HTTP transport, for a live read', () => {
  it('asks for a read only, and hands back what the read depends on', async () => {
    const headers: Array<Record<string, string>> = []
    const http = httpTransport('/api', {
      fetch: async (_url, init) => {
        headers.push(Object.fromEntries(new Headers(init?.headers).entries()))
        return Response.json({
          data: 1,
          depends: [
            entryType,
            payees,
            { topic: 'x' },
            'nonsense',
            { type: 'entry' },
            { topic: 1, type: 'entry' },
          ],
        })
      },
    })
    const response = await http.call('ledger.total', undefined, { readOnly: true })

    expect(headers[0]).toMatchObject({ 'praxem-read-only': '1' })
    // Only well-formed entries: each one is a topic the client will join.
    expect(response.depends).toEqual([entryType, payees])
  })
})
