import { describe, expect, it } from 'vitest'
import type { ReadDependency } from '@praxem/core'
import type { ClientFrame, ServerFrame } from '@praxem/protocol'
import { createClient } from './client'
import type { ReadState } from './reads'
import type { ActionResponse, HttpTransport, RealtimeStatus, RealtimeTransport } from './transport'

const entryType: ReadDependency = { topic: 'changes/entry/org_a', type: 'entry' }
const payees: ReadDependency = {
  topic: 'collection/project:p1:payees',
  collection: 'project:p1:payees',
}

function setup(options: { depends?: (call: number) => ReadDependency[] } = {}) {
  const sent: ClientFrame[] = []
  const handlers = new Set<(frame: ServerFrame) => void>()
  const statusHandlers = new Set<(status: RealtimeStatus) => void>()
  const realtime: RealtimeTransport = {
    status: 'open',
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
  /** Acknowledge every join sent so far. */
  const ready = () => {
    for (const frame of sent)
      if (frame.t === 'topic.join') push({ t: 'topic.ready', topic: frame.topic })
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
    for (const handler of statusHandlers) handler(next)
  }
  return { client, sent, push, ready, hold, setStatus, calls: () => calls }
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
  it('joins what the read depends on, and reads once more after the join', async () => {
    const harness = setup()
    const { total } = await mounted(harness)

    expect(harness.sent).toEqual([
      { t: 'topic.join', topic: 'changes/entry/org_a' },
      { t: 'topic.join', topic: 'collection/project:p1:payees' },
    ])
    // The second read sees what changed between the first and the join.
    expect(harness.calls()).toBe(2)
    expect(total.get()).toEqual({ data: 200, error: undefined, loading: false })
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

  it('reads at most twice for a burst of changes', async () => {
    const harness = setup()
    await mounted(harness)
    const release = harness.hold()
    for (let i = 0; i < 5; i++) harness.push({ t: 'type.changed', type: 'entry' })
    await settle()
    release()
    await settle()

    // One in flight when the burst began, and one after it for the rest.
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
    await settle()

    expect(harness.calls()).toBe(3)
  })

  it('drops its result and reads again as the next principal', async () => {
    const harness = setup()
    const { states } = await mounted(harness)
    harness.client.reset()
    await settle()

    expect(states).toContainEqual({ data: undefined, error: undefined, loading: true })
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

    expect(total.get()).toMatchObject({ data: 200, loading: false })
  })
})
