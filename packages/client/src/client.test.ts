import { describe, expect, it } from 'vitest'
import { NormalizedCache } from './cache'
import { addPendingMessage, applyThreadEvent, emptyThreadState } from './thread-state'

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

describe('derived views', () => {
  it('notifies a collection when an entity it contains changes', () => {
    const cache = new NormalizedCache()
    cache.writeCollection('todos.list', 'todo', [todo('pending')], () => '1')

    let notified = 0
    cache.onCollection('todos.list', () => notified++)

    // The list renders entity data, so a change to a member is a change to
    // the list. Dropping the memoised array is not enough on its own —
    // nothing re-reads it unless the collection's own listeners fire.
    cache.writeEntity(ref, todo('running'))

    expect(notified).toBe(1)
    expect(cache.readCollection<{ status: string }>('todos.list')?.[0]?.status).toBe('running')
  })

  it('returns a stable snapshot for a collection that does not exist', () => {
    const cache = new NormalizedCache()
    expect(cache.getCollection('missing')).toBe(cache.getCollection('missing'))
  })

  it('notifies every collection that references the entity, and only those', () => {
    const cache = new NormalizedCache()
    cache.writeCollection('mine', 'todo', [todo('pending')], () => '1')
    cache.writeCollection('due-today', 'todo', [todo('pending')], () => '1')
    cache.writeCollection('other-list', 'todo', [{ id: '9', title: 'x', status: 'p' }], () => '9')

    const notified: string[] = []
    cache.onCollection('mine', () => notified.push('mine'))
    cache.onCollection('due-today', () => notified.push('due-today'))
    cache.onCollection('other-list', () => notified.push('other-list'))

    cache.writeEntity(ref, todo('running'))

    expect(notified.sort()).toEqual(['due-today', 'mine'])
  })

  it('marks membership stale when an entity appears or disappears', () => {
    const cache = new NormalizedCache()
    cache.writeCollection('todos.list', 'todo', [todo('pending')], () => '1')
    expect(cache.getCollection('todos.list').stale).toBe(false)

    // An update to a known member is not a membership question.
    cache.writeEntity(ref, todo('running'))
    expect(cache.getCollection('todos.list').stale).toBe(false)

    // A delete is: the client cannot know what the server would return now.
    cache.deleteEntity(ref, 9)
    expect(cache.getCollection('todos.list').stale).toBe(true)
  })

  it('bumps a revision on invalidation, so an in-flight refetch can tell', () => {
    const cache = new NormalizedCache()
    cache.writeCollection('todos.list', 'todo', [todo('pending')], () => '1')

    const before = cache.revisionOf('todos.list')
    cache.invalidateCollection('todos.list')

    expect(cache.revisionOf('todos.list')).toBeGreaterThan(before)
  })

  it('keeps two resources apart when a type or id contains the separator', () => {
    const cache = new NormalizedCache()
    // `foo:bar` + `baz` and `foo` + `bar:baz` collide under a naive key.
    cache.writeEntity({ type: 'foo:bar', id: 'baz' }, 'first')
    cache.writeEntity({ type: 'foo', id: 'bar:baz' }, 'second')

    expect(cache.getEntity({ type: 'foo:bar', id: 'baz' })).toBe('first')
    expect(cache.getEntity({ type: 'foo', id: 'bar:baz' })).toBe('second')
  })
})

describe('monotonic reconciliation', () => {
  it('ignores a write that is older than what is held', () => {
    const cache = new NormalizedCache()
    cache.writeEntity(ref, todo('running'), 5)

    // The race this exists for: a slow HTTP response carrying v4 arriving
    // after the socket already delivered v5.
    cache.writeEntity(ref, todo('pending'), 4)

    expect(cache.getEntity<{ status: string }>(ref)?.status).toBe('running')
    expect(cache.versionOf(ref)).toBe(5)
  })

  it('ignores a duplicate of the version already held', () => {
    const cache = new NormalizedCache()
    const seen: unknown[] = []
    cache.writeEntity(ref, todo('running'), 5)
    cache.onEntity(ref, () => seen.push(cache.getEntity(ref)))

    // Both transports carry the same committed version; whichever is second
    // must not re-render every subscriber.
    cache.writeEntity(ref, todo('running'), 5)
    expect(seen).toHaveLength(0)
  })

  it('applies a newer write', () => {
    const cache = new NormalizedCache()
    cache.writeEntity(ref, todo('pending'), 4)
    cache.writeEntity(ref, todo('completed'), 5)

    expect(cache.getEntity<{ status: string }>(ref)?.status).toBe('completed')
  })

  it('orders string versions, so updatedAt works without a counter', () => {
    const cache = new NormalizedCache()
    cache.writeEntity(ref, todo('running'), '2026-08-23T10:00:01.000Z')
    cache.writeEntity(ref, todo('pending'), '2026-08-23T10:00:00.000Z')

    expect(cache.getEntity<{ status: string }>(ref)?.status).toBe('running')
  })

  it('keeps last-write-wins for a resource with no version', () => {
    const cache = new NormalizedCache()
    cache.writeEntity(ref, todo('running'))
    cache.writeEntity(ref, todo('pending'))

    expect(cache.getEntity<{ status: string }>(ref)?.status).toBe('pending')
  })

  it('will not let a stale update resurrect a deleted entity', () => {
    const cache = new NormalizedCache()
    cache.writeEntity(ref, todo('running'), 5)
    cache.deleteEntity(ref, 6)

    cache.writeEntity(ref, todo('running'), 5)
    expect(cache.getEntity(ref)).toBeUndefined()

    // A genuinely newer version is a recreation, and does come back.
    cache.writeEntity(ref, todo('pending'), 7)
    expect(cache.getEntity<{ status: string }>(ref)?.status).toBe('pending')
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

  it('concatenates text deltas in cursor order', () => {
    let state = emptyThreadState()
    state = applyThreadEvent(
      state,
      { type: 'message.started', messageId: 'm1', role: 'assistant' },
      '1',
    )
    state = applyThreadEvent(
      state,
      { type: 'message.part.delta', messageId: 'm1', partId: 'p1', delta: 'Hel' },
      '2',
    )
    state = applyThreadEvent(
      state,
      { type: 'message.part.delta', messageId: 'm1', partId: 'p1', delta: 'lo' },
      '3',
    )

    expect(state.messages[0]?.parts).toHaveLength(1)
    expect(state.messages[0]?.parts[0]?.data).toEqual({ text: 'Hello' })
  })

  it('ignores a delta it has already applied', () => {
    let state = emptyThreadState()
    state = applyThreadEvent(
      state,
      { type: 'message.started', messageId: 'm1', role: 'assistant' },
      '1',
    )
    state = applyThreadEvent(
      state,
      { type: 'message.part.delta', messageId: 'm1', partId: 'p1', delta: 'once' },
      '2',
    )
    // At-least-once delivery redelivers; a delta applied twice would duplicate
    // text, which the cursor guard is what prevents.
    state = applyThreadEvent(
      state,
      { type: 'message.part.delta', messageId: 'm1', partId: 'p1', delta: 'once' },
      '2',
    )

    expect(state.messages[0]?.parts[0]?.data).toEqual({ text: 'once' })
  })

  it('applies a transient event without moving the cursor', () => {
    let state = emptyThreadState()
    state = applyThreadEvent(
      state,
      { type: 'message.started', messageId: 'm1', role: 'assistant' },
      '5',
    )

    state = applyThreadEvent(state, {
      type: 'message.part',
      messageId: 'm1',
      part: { id: 'spinner', name: 'status', data: { label: 'Thinking…' } },
    })

    expect(state.messages[0]?.parts[0]?.data).toEqual({ label: 'Thinking…' })
    // The cursor still points at the last durable event, so a reconnect resumes
    // from there rather than skipping whatever came after it.
    expect(state.cursor).toBe('5')
  })

  it('replaces an optimistic message with the server copy, in place', () => {
    let state = emptyThreadState()
    state = addPendingMessage(state, 'local_1', [
      { id: 'p', name: 'text', data: { text: 'run it' } },
    ])

    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]?.pending).toBe(true)

    // The durable copy carries the clientId back, which is what lets it land in
    // the same position rather than beside its own optimistic twin.
    state = applyThreadEvent(
      state,
      { type: 'message.started', messageId: 'msg_9', role: 'user', clientId: 'local_1' },
      '1',
    )

    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]?.id).toBe('msg_9')
    expect(state.messages[0]?.pending).toBeUndefined()
    // Still showing what the user typed, so nothing blinks.
    expect(state.messages[0]?.parts[0]?.data).toEqual({ text: 'run it' })

    // The server's first part is canonical and replaces the guess.
    state = applyThreadEvent(
      state,
      {
        type: 'message.part',
        messageId: 'msg_9',
        part: { id: 'server_p', name: 'text', data: { text: 'run it' } },
      },
      '2',
    )

    expect(state.messages[0]?.parts).toHaveLength(1)
    expect(state.messages[0]?.parts[0]?.id).toBe('server_p')
  })

  it('leaves an optimistic message alone when another message starts', () => {
    let state = emptyThreadState()
    state = addPendingMessage(state, 'local_1', [])
    state = applyThreadEvent(
      state,
      { type: 'message.started', messageId: 'msg_other', role: 'assistant' },
      '1',
    )

    expect(state.messages).toHaveLength(2)
    expect(state.messages[0]?.pending).toBe(true)
  })

  it('retires transient parts when the message completes', () => {
    let state = emptyThreadState()
    state = applyThreadEvent(
      state,
      { type: 'message.started', messageId: 'm1', role: 'assistant' },
      '1',
    )

    // Durable: the account of what happened.
    state = applyThreadEvent(
      state,
      {
        type: 'message.part',
        messageId: 'm1',
        part: { id: 'answer', name: 'text', data: { text: 'Done in 4 steps.' } },
      },
      '2',
    )

    // Transient: a status line, streamed with no cursor.
    state = applyThreadEvent(state, {
      type: 'message.part',
      messageId: 'm1',
      part: { id: 'status', name: 'progress', data: { message: 'Working…' } },
    })

    expect(state.messages[0]?.parts).toHaveLength(2)

    state = applyThreadEvent(state, { type: 'message.completed', messageId: 'm1' }, '3')

    // A completed message is the transcript, and a status line was never part
    // of it — leaving it would show a spinner under a finished answer.
    expect(state.messages[0]?.parts.map((part) => part.id)).toEqual(['answer'])
  })

  it('keeps a disowned entity on screen and marks it for re-reading', () => {
    const cache = new NormalizedCache()
    const ref = { type: 'todo', id: 't1' }
    cache.writeEntity(ref, { id: 't1', title: 'Draft' }, 1)

    cache.invalidateEntity(ref)

    // Still there, because losing correct-a-second-ago data to show a spinner
    // is the wrong trade — and flagged, so a reader knows to ask again.
    expect(cache.getEntity(ref)).toEqual({ id: 't1', title: 'Draft' })
    expect(cache.isStale(ref)).toBe(true)

    // A canonical value ends the doubt.
    cache.writeEntity(ref, { id: 't1', title: 'Drafted' }, 2)
    expect(cache.isStale(ref)).toBe(false)
    expect(cache.getEntity(ref)).toEqual({ id: 't1', title: 'Drafted' })
  })

  it('does not tombstone on invalidation, so a later update is still accepted', () => {
    const cache = new NormalizedCache()
    const ref = { type: 'todo', id: 't1' }
    cache.writeEntity(ref, { id: 't1', title: 'Draft' }, 5)

    cache.invalidateEntity(ref)

    // A tombstone would make this look like a resurrection and refuse it. The
    // record was never claimed dead — only doubted.
    cache.writeEntity(ref, { id: 't1', title: 'Fresh' }, 6)
    expect(cache.getEntity(ref)).toEqual({ id: 't1', title: 'Fresh' })
  })

  it('changes snapshot identity when doubt is cast, or nothing would re-read', () => {
    const cache = new NormalizedCache()
    const ref = { type: 'todo', id: 't1' }
    cache.writeEntity(ref, { id: 't1', title: 'Draft' })

    let notified = 0
    cache.onEntity(ref, () => {
      notified += 1
    })

    cache.invalidateEntity(ref)

    // useSyncExternalStore compares snapshots by identity: flagging in place
    // would leave every reader unaware that a re-read is owed.
    expect(notified).toBe(1)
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
