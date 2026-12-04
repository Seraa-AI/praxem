import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { ServerFrame } from '@praxem/protocol'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import type { Principal } from './context'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import { createSession } from './session'
import { createThreadRuntime } from './thread-runtime'

const alice: Principal = { orgId: 'org_a', userId: 'alice' }

/** Notes shared explicitly: who may read each is data that can change. */
function build() {
  const sharedWith = new Map<string, Set<string>>([['n1', new Set(['alice'])]])
  // When set, the next resolve decides, then waits: a join whose check has
  // passed but which has not finished.
  let hold: Promise<void> | undefined
  let failing = false
  const notes = definePlugin({
    id: 'notes',
    resources: (resource) => ({
      note: resource({
        schema: z.object({ id: z.string() }),
        resolve: async (ids, ctx) => {
          if (failing) {
            failing = false
            throw new Error('database unavailable')
          }
          const found = ids
            .filter((id) => sharedWith.get(id)?.has(ctx.principal.userId ?? ''))
            .map((id) => ({ id }))
          const waiting = hold
          hold = undefined
          if (waiting) await waiting
          return found
        },
      }),
    }),
  })
  const runtime = createRuntime({
    app: defineApp({ plugins: [notes] }),
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    log: silentSink,
  })
  const threads = createThreadRuntime(runtime)
  const open = (principal: Principal) => {
    const frames: ServerFrame[] = []
    const session = createSession({ runtime, threads, principal, send: (f) => frames.push(f) })
    return { session, frames }
  }
  const update = () =>
    runtime.publish('resource/note/n1', {
      t: 'resource.updated',
      resource: { type: 'note', id: 'n1' },
      data: { id: 'n1' },
    })
  const holdNextResolve = () => {
    let release = () => {}
    hold = new Promise<void>((resolve) => (release = resolve))
    return release
  }
  const failNextResolve = () => void (failing = true)
  return { runtime, open, update, sharedWith, holdNextResolve, failNextResolve }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5))
const updates = (frames: ServerFrame[]) => frames.filter((f) => f.t === 'resource.updated')

describe('revalidating a live session', () => {
  it('drops a subscription whose access was revoked, and tells the client which', async () => {
    const { open, update, sharedWith } = build()
    const { session, frames } = open(alice)
    await session.handle({ t: 'topic.join', topic: 'resource/note/n1' })
    // The join's snapshot is the first; the published update the second.
    await update()
    await settle()
    expect(updates(frames)).toHaveLength(2)

    // The share is removed. Without revalidation the socket keeps receiving.
    sharedWith.get('n1')?.delete('alice')
    expect(await session.revalidate()).toEqual(['resource/note/n1'])
    expect(frames.at(-1)).toEqual({
      t: 'error',
      code: 'forbidden',
      message: 'No longer allowed to observe "resource/note/n1"',
      topic: 'resource/note/n1',
    })

    await update()
    await settle()
    expect(updates(frames)).toHaveLength(2)
  })

  it('treats a check that cannot answer as a refusal', async () => {
    const { open, failNextResolve } = build()
    const { session } = open(alice)
    await session.handle({ t: 'topic.join', topic: 'resource/note/n1' })

    failNextResolve()
    expect(await session.revalidate()).toEqual(['resource/note/n1'])
  })

  it('keeps what is still allowed', async () => {
    const { open, update } = build()
    const { session, frames } = open(alice)
    await session.handle({ t: 'topic.join', topic: 'resource/note/n1' })

    expect(await session.revalidate()).toEqual([])
    await update()
    await settle()
    expect(updates(frames)).toHaveLength(2)
  })

  it('carries on as a new identity, checking every topic as that identity', async () => {
    const { open } = build()
    const { session } = open(alice)
    await session.handle({ t: 'topic.join', topic: 'resource/note/n1' })

    const moved = { orgId: 'org_a', userId: 'alice-in-another-role' }
    expect(await session.revalidate(moved)).toEqual(['resource/note/n1'])
    expect(session.currentPrincipal).toEqual(moved)
  })

  it('waits for a join whose check passed, then checks it again', async () => {
    const { open, sharedWith, holdNextResolve } = build()
    const { session, frames } = open(alice)
    const release = holdNextResolve()
    const joining = session.handle({ t: 'topic.join', topic: 'resource/note/n1' })
    await settle()

    // Revoked after the join's check passed, before it subscribed.
    sharedWith.get('n1')?.delete('alice')
    const revalidating = session.revalidate()
    release()
    await joining

    expect(await revalidating).toEqual(['resource/note/n1'])
    // No snapshot: by the time the join read the record, it was no longer shared.
    expect(frames.map((f) => f.t)).toEqual(['topic.ready', 'error'])
  })

  it('announces a revalidation to every process without reaching any client', async () => {
    const { runtime, open } = build()
    const seen: unknown[] = []
    await runtime.subscribe(runtime.topics.sessionControl(), (message) => seen.push(message))
    const { session, frames } = open(alice)
    await session.handle({ t: 'topic.join', topic: runtime.topics.sessionControl() })

    await runtime.revalidateSessions({ userId: 'alice' })
    await settle()

    expect(seen).toEqual([{ t: 'sessions.revalidate', userId: 'alice' }])
    // A control topic is not observable, and the message is never forwarded.
    expect(frames).toEqual([
      { t: 'error', code: 'forbidden', message: 'Not allowed to observe "control/sessions"' },
    ])
  })
})
