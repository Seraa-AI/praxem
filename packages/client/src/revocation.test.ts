import { describe, expect, it } from 'vitest'
import type { ServerFrame } from '@praxem/protocol'
import { createClient } from './client'
import type { HttpTransport, RealtimeTransport } from './transport'

function client() {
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
    call: async () => ({
      data: [{ id: 'n1' }],
      resources: [{ type: 'note', id: 'n1', data: { id: 'n1' } }],
    }),
    discover: async () => ({ items: [] }),
  }
  const errors: string[] = []
  const instance = createClient({ http, realtime, onError: (error) => errors.push(error.message) })
  const push = (frame: ServerFrame) => {
    for (const handler of handlers) handler(frame)
  }
  return { instance, push, errors }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

const revoked = (topic: string): ServerFrame => ({
  t: 'error',
  code: 'forbidden',
  message: `No longer allowed to observe "${topic}"`,
  topic,
})

describe('a revoked topic', () => {
  it('drops the record it carried', () => {
    const { instance, push, errors } = client()
    push({
      t: 'resource.updated',
      resource: { type: 'note', id: 'n1' },
      data: { id: 'n1' },
      version: 3,
    })
    push(revoked('resource/note/n1'))

    expect(instance.cache.getEntity({ type: 'note', id: 'n1' })).toBeUndefined()
    expect(errors).toEqual(['forbidden: No longer allowed to observe "resource/note/n1"'])

    // Not a tombstone: if access returns, the record can be shown again — even
    // at the version it had, which a deletion would refuse as a straggler.
    push({
      t: 'resource.updated',
      resource: { type: 'note', id: 'n1' },
      data: { id: 'n1' },
      version: 3,
    })
    expect(instance.cache.getEntity({ type: 'note', id: 'n1' })).toEqual({ id: 'n1' })
  })

  it('drops the list it carried, back to unread', async () => {
    const { instance, push } = client()
    const notes = instance.collection('note.list', { action: 'notes.list' })
    await notes.refetch()
    expect(notes.get()).toEqual([{ id: 'n1' }])

    push(revoked('collection/note.list'))
    expect(notes.get()).toBeUndefined()
  })

  it('drops the thread it carried', async () => {
    const { instance, push } = client()
    push({
      t: 'thread.event',
      threadId: 't1',
      event: { type: 'message.started', messageId: 'm1', role: 'user' },
    })
    // Thread frames apply through a queue; wait for the message to be there,
    // or the assertion below would pass on a thread that never held anything.
    await settle()
    expect(instance.thread('t1').state().messages).toHaveLength(1)

    push(revoked('thread/t1'))
    await settle()
    expect(instance.thread('t1').state().messages).toEqual([])
  })

  it('leaves state alone for an error that names no topic', () => {
    const { instance, push } = client()
    push({ t: 'resource.updated', resource: { type: 'note', id: 'n1' }, data: { id: 'n1' } })
    push({ t: 'error', code: 'forbidden', message: 'something else' })
    expect(instance.cache.getEntity({ type: 'note', id: 'n1' })).toEqual({ id: 'n1' })
  })
})
