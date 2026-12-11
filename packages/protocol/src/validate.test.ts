import { describe, expect, it } from 'vitest'
import { decodeClientFrame, decodeServerFrame, encodeFrame } from './codec'
import type { ClientFrame, ServerFrame } from './frames'
import { FrameError } from './validate'

const raw = (value: unknown) => JSON.stringify(value)

describe('client frames', () => {
  const valid: ClientFrame[] = [
    { t: 'topic.join', topic: 'thread/t1', cursor: 'c9' },
    { t: 'topic.leave', topic: 'thread/t1' },
    {
      t: 'thread.send',
      threadId: 't1',
      definition: 'todos.conversation',
      message: {
        clientId: 'local_1',
        parts: [
          { type: 'text', text: 'hello' },
          { type: 'resource', resource: { type: 'todo', id: '1' } },
          { type: 'command', action: 'todos.start', input: { id: '1' } },
        ],
      },
    },
    { t: 'thread.stop', threadId: 't1' },
  ]

  it('accepts every frame the client sends, unchanged', () => {
    for (const frame of valid) expect(decodeClientFrame(encodeFrame(frame))).toEqual(frame)
  })

  it('tolerates a field it does not know, so a newer client is not refused', () => {
    expect(decodeClientFrame(raw({ t: 'topic.leave', topic: 'a', since: 3 }))).toMatchObject({
      t: 'topic.leave',
    })
  })

  it.each([
    ['not JSON', '{"t":', 'not JSON'],
    ['not an object', raw([1, 2]), 'must be an object'],
    ['an unknown type', raw({ t: 'admin.shutdown' }), 'unknown frame type "admin.shutdown"'],
    ['a join with no topic', raw({ t: 'topic.join' }), '"topic" must be a non-empty string'],
    ['a numeric cursor', raw({ t: 'topic.join', topic: 'a', cursor: 4 }), '"cursor"'],
    ['a send with no message', raw({ t: 'thread.send', threadId: 't' }), '"message" must be'],
    [
      'a part of an unknown type',
      raw({ t: 'thread.send', threadId: 't', message: { parts: [{ type: 'image' }] } }),
      'message.parts[0]: unknown part type "image"',
    ],
    [
      'a command with no action',
      raw({ t: 'thread.send', threadId: 't', message: { parts: [{ type: 'command' }] } }),
      'message.parts[0]: "action"',
    ],
    [
      'too many parts',
      raw({
        t: 'thread.send',
        threadId: 't',
        message: { parts: Array.from({ length: 101 }, () => ({ type: 'text', text: 'x' })) },
      }),
      'more than 100',
    ],
    ['an oversized topic', raw({ t: 'topic.leave', topic: 'x'.repeat(1025) }), 'longer than 1024'],
  ])('refuses %s, saying why', (_name, input, reason) => {
    expect(() => decodeClientFrame(input)).toThrow(FrameError)
    expect(() => decodeClientFrame(input)).toThrow(reason)
  })

  it('refuses a frame over the size limit before parsing it', () => {
    const big = raw({ t: 'topic.leave', topic: 'a', padding: 'é'.repeat(600_000) })
    expect(() => decodeClientFrame(big)).toThrow(/exceeds 1048576/)
    expect(() =>
      decodeClientFrame(raw({ t: 'topic.leave', topic: 'a' }), { maxBytes: 10 }),
    ).toThrow(/exceeds 10/)
  })

  it('does not echo a long value back in the error', () => {
    const error = (() => {
      try {
        decodeClientFrame(raw({ t: 'x'.repeat(10_000) }))
      } catch (caught) {
        return caught
      }
    })()
    expect(error instanceof Error ? error.message.length : Infinity).toBeLessThan(120)
  })
})

describe('server frames', () => {
  const valid: ServerFrame[] = [
    { t: 'topic.ready', topic: 'thread/t1', cursor: 'c1', resume: 'offset' },
    {
      t: 'thread.event',
      threadId: 't1',
      cursor: 'c2',
      event: { type: 'message.completed', messageId: 'm1' },
    },
    { t: 'resource.updated', resource: { type: 'todo', id: '1' }, data: { id: '1' }, version: 3 },
    { t: 'resource.deleted', resource: { type: 'todo', id: '1' } },
    { t: 'resource.invalidated', resource: { type: 'todo', id: '1' } },
    { t: 'collection.invalidated', collection: 'todo.list' },
    { t: 'type.changed', type: 'todo' },
    {
      t: 'collection.changed',
      collection: 'mine',
      added: [{ resource: { type: 'todo', id: '1' }, data: {}, version: 'v2' }],
      removed: [{ type: 'todo', id: '2' }],
    },
    { t: 'error', code: 'forbidden', message: 'no', topic: 'thread/t1' },
  ]

  it('accepts every frame the server sends, unchanged', () => {
    for (const frame of valid) expect(decodeServerFrame(encodeFrame(frame))).toEqual(frame)
  })

  it.each([
    ['a resource without an id', raw({ t: 'resource.updated', resource: { type: 'todo' } })],
    [
      'a boolean version',
      raw({ t: 'resource.deleted', resource: { type: 'a', id: '1' }, version: true }),
    ],
    ['an event with no type', raw({ t: 'thread.event', threadId: 't', event: {} })],
    ['a malformed added entry', raw({ t: 'collection.changed', collection: 'c', added: [{}] })],
    ['a type change with no type', raw({ t: 'type.changed' })],
    ['an unknown type', raw({ t: 'resource.teleported' })],
  ])('refuses %s', (_name, input) => {
    expect(() => decodeServerFrame(input)).toThrow(FrameError)
  })
})
