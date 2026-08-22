import { describe, expect, it } from 'vitest'
import { NormalizedCache } from './cache'
import { applyThreadEvent, emptyThreadState } from './thread-state'

const todo = (status: string) => ({ id: '1', title: 'Buy milk', status })
const ref = { type: 'todo', id: '1' }

describe('normalized cache', () => {
  it('keeps one canonical entity that every reader sees', () => {
    const cache = new NormalizedCache()
    const seen: unknown[] = []
    cache.onEntity(ref, () => seen.push(cache.getEntity(ref)))

    cache.writeCollection(
      'todos.list',
      'todo',
      [todo('pending')],
      (entity) => (entity as { id: string }).id,
    )
    cache.writeEntity(ref, todo('running'))

    expect(cache.getEntity(ref)).toEqual(todo('running'))
    // The collection holds a reference, so it resolves to the updated entity.
    expect(cache.readCollection('todos.list')).toEqual([todo('running')])
    expect(seen).toHaveLength(2)
  })

  it('returns the same array until something it references changes', () => {
    const cache = new NormalizedCache()
    cache.writeCollection('todos.list', 'todo', [todo('pending')], () => '1')

    const first = cache.readCollection('todos.list')
    // React compares snapshots by identity; a fresh array every read is an
    // infinite render loop.
    expect(cache.readCollection('todos.list')).toBe(first)

    cache.writeEntity(ref, todo('running'))
    expect(cache.readCollection('todos.list')).not.toBe(first)
  })

  it('marks a collection stale rather than guessing membership', () => {
    const cache = new NormalizedCache()
    cache.writeCollection('todos.list', 'todo', [todo('pending')], () => '1')
    expect(cache.getCollection('todos.list').stale).toBe(false)

    cache.invalidateCollection('todos.list')
    expect(cache.getCollection('todos.list').stale).toBe(true)
    // Still readable while stale — the refetch replaces it.
    expect(cache.readCollection('todos.list')).toHaveLength(1)
  })

  it('invalidates collections holding a deleted entity', () => {
    const cache = new NormalizedCache()
    cache.writeCollection('todos.list', 'todo', [todo('pending')], () => '1')
    cache.deleteEntity(ref)

    expect(cache.getEntity(ref)).toBeUndefined()
    expect(cache.getCollection('todos.list').stale).toBe(true)
  })
})

describe('thread reducer', () => {
  it('replaces a part written under the same id', () => {
    let state = emptyThreadState()
    state = applyThreadEvent(
      state,
      { type: 'message.started', messageId: 'm1', role: 'assistant' },
      '1',
    )
    state = applyThreadEvent(
      state,
      {
        type: 'message.part',
        messageId: 'm1',
        part: { id: 'p1', name: 'progress', data: { progress: 0.1 } },
      },
      '2',
    )
    state = applyThreadEvent(
      state,
      {
        type: 'message.part',
        messageId: 'm1',
        part: { id: 'p1', name: 'progress', data: { progress: 0.9 } },
      },
      '3',
    )

    expect(state.messages[0]?.parts).toHaveLength(1)
    expect(state.messages[0]?.parts[0]?.data).toEqual({ progress: 0.9 })
  })

  it('ignores events at or before the current cursor, so replay cannot duplicate', () => {
    let state = emptyThreadState()
    state = applyThreadEvent(state, { type: 'message.started', messageId: 'm1', role: 'user' }, '5')
    const before = state

    state = applyThreadEvent(
      state,
      { type: 'message.started', messageId: 'm2', role: 'assistant' },
      '4',
    )
    expect(state).toBe(before)

    state = applyThreadEvent(
      state,
      { type: 'message.started', messageId: 'm2', role: 'assistant' },
      '6',
    )
    expect(state.messages).toHaveLength(2)
  })

  it('returns one shared empty state, so an unstarted thread does not churn', () => {
    expect(emptyThreadState()).toBe(emptyThreadState())
  })

  it('records failure on the message it belongs to', () => {
    let state = emptyThreadState()
    state = applyThreadEvent(
      state,
      { type: 'message.started', messageId: 'm1', role: 'assistant' },
      '1',
    )
    state = applyThreadEvent(
      state,
      {
        type: 'message.failed',
        messageId: 'm1',
        error: { code: 'action_failed', message: 'nope' },
      },
      '2',
    )

    expect(state.messages[0]?.status).toBe('failed')
    expect(state.messages[0]?.error?.message).toBe('nope')
  })
})
