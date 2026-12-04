import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { definePart } from '@praxem/core'
import type { ServerFrame } from '@praxem/protocol'
import { createClient } from './client'
import type { HttpTransport, RealtimeTransport } from './transport'

/**
 * A part written under one schema and replayed to a client built against a
 * newer one. It must be dropped and reported, and the rest of the thread must
 * still render: one stale part is not a reason to lose a conversation.
 */
describe('a stored part that the client schema no longer accepts', () => {
  it('is dropped and reported, and the rest of the thread renders', async () => {
    const handlers = new Set<(frame: ServerFrame) => void>()
    const realtime: RealtimeTransport = {
      status: 'open',
      send: () => {},
      onFrame: (handler) => {
        handlers.add(handler)
        return () => void handlers.delete(handler)
      },
      onStatus: () => () => {},
      connect: () => {},
      close: () => {},
    }
    const http: HttpTransport = {
      call: async () => ({ data: null }),
      discover: async () => ({ items: [] }),
    }
    const errors: string[] = []
    // This client's version requires a `percent`; the stored part predates it.
    const progress = definePart({ schema: z.object({ label: z.string(), percent: z.number() }) })
    const client = createClient({
      http,
      realtime,
      parts: { 'todos.progress': progress },
      onError: (error) => errors.push(error.message),
    })
    const push = (frame: ServerFrame) => {
      for (const handler of handlers) handler(frame)
    }

    push({
      t: 'thread.event',
      threadId: 't1',
      cursor: '1',
      event: { type: 'message.started', messageId: 'm1', role: 'assistant' },
    })
    push({
      t: 'thread.event',
      threadId: 't1',
      cursor: '2',
      event: {
        type: 'message.part',
        messageId: 'm1',
        part: { id: 'p1', name: 'todos.progress', data: { label: 'Working' } },
      },
    })
    push({
      t: 'thread.event',
      threadId: 't1',
      cursor: '3',
      event: {
        type: 'message.part',
        messageId: 'm1',
        part: { id: 'p2', name: 'text', data: { text: 'Done.' } },
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))

    const [message] = client.thread('t1').state().messages
    expect(message?.parts.map((part) => part.id)).toEqual(['p2'])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatch(/^Dropped part "todos.progress"/)
  })
})
