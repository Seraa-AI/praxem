import { describe, expect, it } from 'vitest'
import {
  createMemoryBackplane,
  createMemoryThreadStore,
  createRuntime,
  createSession,
  createThreadRuntime,
  definePart,
  defineApp,
  silentSink,
  type Session,
  type ThreadStore,
} from '@praxem/core'
import type { ServerFrame, ThreadEvent } from '@praxem/protocol'
import { createClient } from './client'
import type { HttpTransport, RealtimeStatus, RealtimeTransport } from './transport'

/**
 * The case study's second blocker, end to end: a server that answers a stale
 * cursor with the whole history and `resume: 'expired'`, and a client that
 * must end up holding that history rather than an empty thread.
 */

const principal = { orgId: 'org_1', userId: 'u1' }
const http: HttpTransport = {
  call: async () => ({ data: null }),
  discover: async () => ({ items: [] }),
}

/** A log whose retention has dropped the cursors a client may still hold. */
function truncatableThreads() {
  const inner = createMemoryThreadStore()
  let truncated = false
  const store: ThreadStore = {
    ...inner,
    describeResume: async (threadId, cursor) => {
      const facts = await inner.describeResume(threadId, cursor)
      return truncated && cursor !== undefined ? { ...facts, cursorFound: false } : facts
    },
  }
  return { store, truncate: () => void (truncated = true) }
}

function realtimeOver(open: (send: (frame: ServerFrame) => void) => Session) {
  const frameHandlers = new Set<(frame: ServerFrame) => void>()
  const statusHandlers = new Set<(status: RealtimeStatus) => void>()
  let session: Session | undefined
  let status: RealtimeStatus = 'idle'
  const setStatus = (next: RealtimeStatus) => {
    status = next
    for (const handler of statusHandlers) handler(next)
  }
  const connect = () => {
    const mine: Session = open((frame) => {
      if (session === mine) for (const handler of frameHandlers) handler(frame)
    })
    session = mine
    setStatus('open')
  }
  const transport: RealtimeTransport = {
    get status() {
      return status
    },
    send: (frame) => void session?.handle(frame),
    onFrame: (handler) => {
      frameHandlers.add(handler)
      return () => void frameHandlers.delete(handler)
    },
    onStatus: (handler) => {
      statusHandlers.add(handler)
      return () => void statusHandlers.delete(handler)
    },
    connect: () => {
      if (!session) connect()
    },
    reconnect: () => {
      session?.close()
      session = undefined
      connect()
    },
    close: () => {
      session?.close()
      session = undefined
      setStatus('closed')
    },
  }
  return transport
}

const message = (id: string, text: string): ThreadEvent[] => [
  { type: 'message.started', messageId: id, role: 'user' },
  { type: 'message.part', messageId: id, part: { id: `${id}_p`, name: 'text', data: text } },
  { type: 'message.completed', messageId: id },
]

async function setup() {
  const { store, truncate } = truncatableThreads()
  const runtime = createRuntime({
    app: defineApp({ plugins: [] }),
    backplane: createMemoryBackplane(),
    threads: store,
    log: silentSink,
  })
  const threads = createThreadRuntime(runtime)
  await store.create({ id: 't1', orgId: principal.orgId })
  const write = async (events: ThreadEvent[]) => {
    for (const event of events) await runtime.emitThreadEvent('t1', event)
  }
  const realtime = realtimeOver((send) => createSession({ runtime, threads, principal, send }))
  const client = createClient({ http, realtime })
  client.connect()
  return { client, realtime, write, truncate }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10))
const texts = (state: { messages: Array<{ id: string }> }) => state.messages.map((m) => m.id)

describe('rejoining after the cursor expired', () => {
  it('ends with the replayed history, not an empty thread', async () => {
    const { client, realtime, write, truncate } = await setup()
    await write([...message('m1', 'first'), ...message('m2', 'second')])
    const thread = client.thread('t1')
    thread.subscribe(() => {})
    await settle()
    expect(texts(thread.state())).toEqual(['m1', 'm2'])

    // The log no longer holds this client's cursor; it rejoins.
    truncate()
    realtime.reconnect?.()
    await settle()

    expect(texts(thread.state())).toEqual(['m1', 'm2'])
  })

  it('replaces a stale partial history with the full one', async () => {
    const { client, realtime, write, truncate } = await setup()
    await write(message('m1', 'first'))
    const thread = client.thread('t1')
    thread.subscribe(() => {})
    await settle()

    // Written while this client was away, with its cursor then expiring.
    realtime.close()
    await write([...message('m2', 'second'), ...message('m3', 'third')])
    truncate()
    realtime.connect()
    await settle()

    expect(texts(thread.state())).toEqual(['m1', 'm2', 'm3'])
  })
})

describe('thread frames', () => {
  it('apply in the order they arrived, even when a part validates asynchronously', async () => {
    const http2: HttpTransport = http
    const frames = new Set<(frame: ServerFrame) => void>()
    const realtime: RealtimeTransport = {
      status: 'open',
      send: () => {},
      onFrame: (handler) => {
        frames.add(handler)
        return () => void frames.delete(handler)
      },
      onStatus: () => () => {},
      connect: () => {},
      close: () => {},
    }
    // A schema that takes a moment, as one checking a remote catalogue would.
    const slow = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate: async (value: unknown) => {
          await new Promise((resolve) => setTimeout(resolve, 5))
          return { value }
        },
      },
    }
    const client = createClient({
      http: http2,
      realtime,
      parts: { text: definePart({ schema: slow }) },
    })
    const push = (event: ThreadEvent) => {
      for (const handler of frames) handler({ t: 'thread.event', threadId: 't1', event })
    }

    push({ type: 'message.started', messageId: 'm1', role: 'assistant' })
    push({
      type: 'message.part',
      messageId: 'm1',
      part: { id: 'p1', name: 'text', data: { text: 'Hello' } },
    })
    // Arrives after the part, needs no validation, and appends to it.
    push({ type: 'message.part.delta', messageId: 'm1', partId: 'p1', delta: ', world' })
    // Until the slow part has landed, not for a fixed time: a 5ms validation
    // behind a 10ms sleep failed on a loaded CI runner.
    const parts = () => client.thread('t1').state().messages[0]?.parts ?? []
    const deadline = Date.now() + 2_000
    while (parts().length === 0 && Date.now() < deadline) await settle()

    expect(client.thread('t1').state().messages[0]?.parts).toEqual([
      expect.objectContaining({ id: 'p1', data: { text: 'Hello, world' } }),
    ])
  })
})
