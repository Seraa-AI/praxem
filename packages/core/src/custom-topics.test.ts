import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { ServerFrame } from '@praxem/protocol'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { RuntimeError } from './runtime'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import { createSession } from './session'
import { createThreadRuntime } from './thread-runtime'
import { defineTopic } from './topics'

const member = { orgId: 'org_a', userId: 'u1' }
const outsider = { orgId: 'org_b', userId: 'u2' }

/** Which org each board belongs to, as the app's own data would say. */
// `x` exists and is the member's, so only the params schema can refuse it.
const boards = new Map([
  ['b1', 'org_a'],
  ['x', 'org_a'],
])

function build() {
  const plugin = definePlugin({
    id: 'boards',
    topics: {
      // Joinable: claims its strings, and asks who may.
      board: defineTopic({
        params: z.object({ boardId: z.string().min(2) }),
        key: ({ boardId }) => `boards/${boardId}`,
        parse: (topic) =>
          topic.startsWith('boards/') ? { boardId: topic.slice('boards/'.length) } : undefined,
        access: ({ principal, params }) => boards.get(params.boardId) === principal.orgId,
      }),
      // Claims its string, but says nothing about who may join: nobody may.
      audit: defineTopic({
        key: () => 'audit/all',
        parse: (topic) => topic === 'audit/all',
      }),
      // Refuses with its own error, which reads as no.
      sealed: defineTopic({
        key: () => 'sealed',
        parse: (topic) => topic === 'sealed',
        access: () => {
          throw new RuntimeError('forbidden', 'sealed')
        },
      }),
      // Fails to answer, which is a fault rather than a refusal.
      broken: defineTopic({
        key: () => 'broken',
        parse: (topic) => topic === 'broken',
        access: () => {
          throw new Error('authorization service unavailable')
        },
      }),
    },
  })
  const runtime = createRuntime({
    app: defineApp({ plugins: [plugin] }),
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    log: silentSink,
  })
  return { runtime, threads: createThreadRuntime(runtime) }
}

describe('app-declared topics', () => {
  it('admit a join only through a definition that claims it and admits the caller', async () => {
    const { runtime } = build()
    expect(await runtime.canObserve(member, 'boards/b1')).toBe(true)
    expect(await runtime.canObserve(outsider, 'boards/b1')).toBe(false)
  })

  it('refuse a name nobody claims, and params that fail the schema', async () => {
    const { runtime } = build()
    expect(await runtime.canObserve(member, 'presence/room-1')).toBe(false)
    // `x` is the member's board, but `boardId` must be at least two characters.
    expect(await runtime.canObserve(member, 'boards/x')).toBe(false)
  })

  it('refuse a claimed topic that declares no access, or refuses itself', async () => {
    const { runtime } = build()
    expect(await runtime.canObserve(member, 'audit/all')).toBe(false)
    expect(await runtime.canObserve(member, 'sealed')).toBe(false)
  })

  it('let a policy that fails to answer propagate, rather than read as yes or no', async () => {
    const { runtime } = build()
    await expect(runtime.canObserve(member, 'broken')).rejects.toThrow('authorization service')
  })

  it('sends a refused joiner nothing published to the topic', async () => {
    const { runtime, threads } = build()
    const watch = async (principal: typeof member) => {
      const frames: ServerFrame[] = []
      const session = createSession({ runtime, threads, principal, send: (f) => frames.push(f) })
      await session.handle({ t: 'topic.join', topic: 'boards/b1' })
      return frames
    }
    const allowed = await watch(member)
    const refused = await watch(outsider)

    await runtime.publish('boards/b1', { t: 'collection.invalidated', collection: 'cards' })
    await new Promise((resolve) => setTimeout(resolve, 5))

    expect(allowed.map((f) => f.t)).toEqual(['topic.ready', 'collection.invalidated'])
    expect(refused.map((f) => f.t)).toEqual(['error'])
  })
})
