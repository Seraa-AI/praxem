import { ClientResetError } from './transport'
import { describe, expect, it } from 'vitest'
import type { ClientFrame, ServerFrame } from '@praxem/protocol'
import { createClient } from './client'
import type { ActionResponse, HttpTransport, RealtimeStatus, RealtimeTransport } from './transport'

const note = (id: string, version = 1) => ({ id, title: `note ${id}`, version })
const envelope = (entity: { id: string; version: number }) => ({
  type: 'note',
  id: entity.id,
  version: entity.version,
  data: entity,
})

/** An HTTP transport whose responses the test releases, recording each call. */
function scriptedHttp() {
  const calls: Array<{ action: string; input: unknown; release: (r: ActionResponse) => void }> = []
  const http: HttpTransport = {
    call: (action, input) =>
      new Promise((resolve) => {
        calls.push({ action, input, release: resolve })
      }),
    discover: async () => ({ items: [] }),
  }
  const last = () => {
    const call = calls.at(-1)
    if (!call) throw new Error('no call was made')
    return call
  }
  return { http, calls, last }
}

/** Lets awaited microtasks settle between a release and an assertion. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('paginated collections', () => {
  const source = { action: 'notes.page', input: { query: 'q' }, paginated: true }

  it('appends the next page after the first, skipping identities already held', async () => {
    const { http, calls, last } = scriptedHttp()
    const client = createClient({ http })
    const notes = client.collection<ReturnType<typeof note>>('notes', source)

    const first = notes.refetch()
    last().release({
      data: { items: [note('1'), note('2')], nextCursor: 'c2' },
      resources: [envelope(note('1')), envelope(note('2'))],
    })
    await first
    expect(notes.hasMore()).toBe(true)

    const more = notes.fetchMore()
    expect(last().input).toEqual({ query: 'q', cursor: 'c2' })
    // `2` again: something was inserted between the two reads and shifted it.
    last().release({
      data: { items: [note('2'), note('3')] },
      resources: [envelope(note('2')), envelope(note('3'))],
    })
    await more

    expect(notes.get()?.map((entry) => entry.id)).toEqual(['1', '2', '3'])
    expect(notes.hasMore()).toBe(false)
    expect(calls).toHaveLength(2)
  })

  it('reads the first page again on refetch, replacing what was loaded', async () => {
    const { http, last } = scriptedHttp()
    const client = createClient({ http })
    const notes = client.collection<ReturnType<typeof note>>('notes', source)

    const first = notes.refetch()
    last().release({ data: { items: [], nextCursor: 'c2' }, resources: [envelope(note('1'))] })
    await first
    const more = notes.fetchMore()
    last().release({ data: { items: [] }, resources: [envelope(note('2'))] })
    await more

    const again = notes.refetch()
    expect(last().input).toEqual({ query: 'q' })
    last().release({ data: { items: [], nextCursor: 'c9' }, resources: [envelope(note('5'))] })
    await again

    expect(notes.get()?.map((entry) => entry.id)).toEqual(['5'])
    expect(notes.hasMore()).toBe(true)
  })

  it('refuses a page that is not a page, naming the action', async () => {
    const { http, last } = scriptedHttp()
    const notes = createClient({ http }).collection('notes', { ...source, type: 'note' })

    const read = notes.refetch()
    last().release({ data: [note('1')] })
    await expect(read).rejects.toThrow('"notes.page" is used as a paginated collection')
  })
})

describe('reset', () => {
  it('empties the cache and notifies what was watching it', async () => {
    const { http, last } = scriptedHttp()
    const client = createClient({ http })
    const notes = client.collection('notes', { action: 'notes.list' })
    const seen: unknown[] = []
    notes.subscribe((value) => seen.push(value))

    const read = notes.refetch()
    last().release({ data: [], resources: [envelope(note('1'))] })
    await read
    client.reset()

    expect(notes.get()).toBeUndefined()
    expect(client.resource('note', '1').get()).toBeUndefined()
    expect(seen.at(-1)).toBeUndefined()
  })

  it('discards a read that left before the reset', async () => {
    const { http, last } = scriptedHttp()
    const client = createClient({ http })
    const notes = client.collection('notes', { action: 'notes.list' })

    const read = notes.refetch()
    client.reset()
    // The previous principal's answer arrives after the switch.
    last().release({ data: [], resources: [envelope(note('secret'))] })
    await read

    expect(notes.get()).toBeUndefined()
    expect(client.resource('note', 'secret').get()).toBeUndefined()
  })

  it('discards an action response that left before the reset', async () => {
    const { http, last } = scriptedHttp()
    const client = createClient({ http })

    const call = client.actions['notes.get']?.({ id: 'secret' })
    client.reset()
    last().release({ data: note('secret'), resources: [envelope(note('secret'))] })
    // Not handed to the caller either: it is the previous principal's result.
    await expect(call).rejects.toBeInstanceOf(ClientResetError)

    expect(client.resource('note', 'secret').get()).toBeUndefined()
  })
})

/** A socket whose open and drop the test drives, recording what it was asked. */
function fakeRealtime() {
  const sent: ClientFrame[] = []
  const statusHandlers = new Set<(status: RealtimeStatus) => void>()
  let status: RealtimeStatus = 'idle'
  let reconnects = 0
  const setStatus = (next: RealtimeStatus) => {
    status = next
    for (const handler of statusHandlers) handler(next)
  }
  const transport: RealtimeTransport = {
    get status() {
      return status
    },
    send: (frame) => void sent.push(frame),
    onFrame: (_handler: (frame: ServerFrame) => void) => () => {},
    onStatus: (handler) => {
      statusHandlers.add(handler)
      return () => statusHandlers.delete(handler)
    },
    connect: () => {},
    reconnect: () => {
      reconnects++
      setStatus('closed')
      setStatus('open')
    },
    close: () => setStatus('closed'),
  }
  return {
    transport,
    sent,
    reconnects: () => reconnects,
    open: () => setStatus('open'),
    drop: () => setStatus('closed'),
  }
}

describe('reconnects', () => {
  it('marks everything stale after a reconnect, but not on the first open', async () => {
    const { http, last } = scriptedHttp()
    const socket = fakeRealtime()
    const client = createClient({ http, realtime: socket.transport })
    const notes = client.collection('notes', { action: 'notes.list' })

    socket.open()
    const read = notes.refetch()
    last().release({ data: [], resources: [envelope(note('1'))] })
    await read
    expect(notes.isStale()).toBe(false)

    socket.drop()
    socket.open()

    expect(notes.isStale()).toBe(true)
    expect(client.resource('note', '1').isStale()).toBe(true)
    // Kept on screen while it reads again.
    expect(client.resource('note', '1').get()).toEqual(note('1'))
  })

  it('can be told not to', async () => {
    const { http, last } = scriptedHttp()
    const socket = fakeRealtime()
    const client = createClient({ http, realtime: socket.transport, refetchOnReconnect: false })
    const notes = client.collection('notes', { action: 'notes.list' })

    socket.open()
    const read = notes.refetch()
    last().release({ data: [], resources: [envelope(note('1'))] })
    await read
    socket.drop()
    socket.open()

    expect(notes.isStale()).toBe(false)
  })

  it('reconnects the socket on reset, so the session is the new principal', async () => {
    const socket = fakeRealtime()
    const client = createClient({ http: scriptedHttp().http, realtime: socket.transport })
    socket.open()

    client.reset()
    await settle()
    expect(socket.reconnects()).toBe(1)
  })
})
