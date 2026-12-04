import { describe, expect, it } from 'vitest'
import type { ClientFrame, ServerFrame } from '@praxem/protocol'
import { createClient } from './client'
import type { HttpTransport, RealtimeStatus, RealtimeTransport } from './transport'

function setup() {
  const sent: ClientFrame[] = []
  const handlers = new Set<(frame: ServerFrame) => void>()
  const statusHandlers = new Set<(status: RealtimeStatus) => void>()
  let status: RealtimeStatus = 'open'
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
  const calls: string[] = []
  const http: HttpTransport = {
    call: async (action) => {
      calls.push(action)
      return { data: [] }
    },
    discover: async () => ({ items: [] }),
  }
  const client = createClient({ http, realtime })
  const push = (frame: ServerFrame) => {
    for (const handler of handlers) handler(frame)
  }
  const setStatus = (next: RealtimeStatus) => {
    status = next
    for (const handler of statusHandlers) handler(next)
  }
  return { client, sent, calls, push, setStatus }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('a list read with its join in flight', () => {
  it('waits for the join to be acknowledged, so no change falls between them', async () => {
    const { client, sent, calls, push } = setup()
    const notes = client.collection('note.list', { action: 'notes.list' })
    notes.subscribe(() => {})
    const reading = notes.refetch()
    await settle()

    expect(sent).toEqual([{ t: 'topic.join', topic: 'collection/note.list' }])
    expect(calls).toEqual([])

    push({ t: 'topic.ready', topic: 'collection/note.list' })
    await settle()
    expect(calls).toEqual(['notes.list'])
    await reading
  })

  it('reads once the join is refused, rather than waiting on it', async () => {
    const { client, calls, push } = setup()
    const notes = client.collection('note.list', { action: 'notes.list' })
    notes.subscribe(() => {})
    const reading = notes.refetch()
    push({ t: 'error', code: 'forbidden', message: 'no', topic: 'collection/note.list' })
    // Promptly — not after the timeout that bounds a lost acknowledgement.
    await settle()
    expect(calls).toEqual(['notes.list'])
    await reading
  })

  it('reads once the socket the join was sent on is gone', async () => {
    const { client, calls, setStatus } = setup()
    const notes = client.collection('note.list', { action: 'notes.list' })
    notes.subscribe(() => {})
    const reading = notes.refetch()
    setStatus('closed')
    await settle()
    expect(calls).toEqual(['notes.list'])
    await reading
  })

  it('does not wait at all when nothing is joining', async () => {
    const { client, calls } = setup()
    const notes = client.collection('note.list', { action: 'notes.list' })
    void notes.refetch()
    // The call leaves in the same turn: no tick spent waiting for nothing.
    expect(calls).toEqual(['notes.list'])
  })
})
