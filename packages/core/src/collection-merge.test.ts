import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { ServerFrame } from '@praxem/protocol'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import type { Principal } from './context'
import { createHttpHandler } from './http'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import { createSession } from './session'
import { ChangeSet, resourceStore } from './store'
import { createThreadRuntime } from './thread-runtime'

const alice: Principal = { orgId: 'org_a', userId: 'alice' }
const bob: Principal = { orgId: 'org_a', userId: 'bob' }

const ConnectionSchema = z.object({
  id: z.string(),
  owner: z.string(),
  account: z.string(),
  archived: z.boolean(),
})
type Connection = z.infer<typeof ConnectionSchema>

/** One person's connections: the list a merge may be sent on, because it is the same for every reader. */
const mine = (principal: Principal) => `connections:${principal.orgId}:${principal.userId}`
const archive = (principal: Principal) => `archive:${principal.orgId}:${principal.userId}`

function build() {
  const rows: Connection[] = []

  const store = (principal: Principal) =>
    resourceStore<typeof ConnectionSchema, Connection, void, Omit<Connection, 'id'>>(
      'connection',
      {
        get: async (id) => rows.find((row) => row.id === id) ?? null,
        list: async () => rows.filter((row) => row.owner === principal.userId),
        create: async (data) => {
          const row = { ...data, id: `c${rows.length + 1}` }
          rows.push(row)
          return row
        },
        update: async (id, patch) => {
          const row = rows.find((candidate) => candidate.id === id)
          if (!row) throw new Error(`no ${id}`)
          Object.assign(row, patch)
          return row
        },
        delete: async (id) => {
          const index = rows.findIndex((row) => row.id === id)
          if (index >= 0) rows.splice(index, 1)
        },
      },
      {
        serves: ConnectionSchema,
        collections: (row) => [
          row.archived ? archive(principal) : mine(principal),
          // Shared across everyone, so never sent as entries.
          'connection.list',
        ],
        mergeable: (name) => name.startsWith('connections:') || name.startsWith('archive:'),
      },
    )

  const connections = definePlugin({
    id: 'connections',
    store:
      () =>
      ({ principal }) => ({ connections: store(principal) }),
    resources: (resource) => ({
      connection: resource({
        schema: ConnectionSchema,
        resolve: async (ids, ctx) =>
          (await ctx.store.connections.list()).filter((row) => ids.includes(row.id)),
        collections: {
          owns: (name) => name.startsWith('connections:') || name.startsWith('archive:'),
          // Only the person a scoped list belongs to may watch it.
          canWatch: ({ name }, ctx) =>
            name === mine(ctx.principal) || name === archive(ctx.principal),
        },
      }),
    }),
    actions: (action) => ({
      connect: action({
        input: z.object({ account: z.string() }),
        output: ConnectionSchema,
        execute: (input, ctx) =>
          ctx.store.connections.create({
            account: input.account,
            owner: ctx.principal.userId ?? '',
            archived: false,
          }),
      }),
      archive: action({
        input: z.object({ id: z.string() }),
        output: ConnectionSchema,
        execute: (input, ctx) => ctx.store.connections.update(input.id, { archived: true }),
      }),
      disconnect: action({
        input: z.object({ id: z.string() }),
        output: z.object({ id: z.string() }),
        execute: async (input, ctx) => {
          await ctx.store.connections.delete(input.id)
          return input
        },
      }),
      flicker: action({
        input: z.object({ account: z.string() }),
        output: z.literal(true),
        execute: async (input, ctx) => {
          const row = await ctx.store.connections.create({
            account: input.account,
            owner: ctx.principal.userId ?? '',
            archived: false,
          })
          await ctx.store.connections.delete(row.id)
          return true
        },
      }),
      fails: action({
        input: z.object({ account: z.string() }),
        output: z.literal(true),
        execute: async (input, ctx) => {
          await ctx.store.connections.create({
            account: input.account,
            owner: ctx.principal.userId ?? '',
            archived: false,
          })
          throw new Error('after the write')
        },
      }),
    }),
  })

  const runtime = createRuntime({
    app: defineApp({ plugins: [connections] }),
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    log: silentSink,
  })
  const threads = createThreadRuntime(runtime)

  const watch = async (principal: Principal, topic: string) => {
    const frames: ServerFrame[] = []
    const session = createSession({ runtime, threads, principal, send: (f) => frames.push(f) })
    await session.handle({ t: 'topic.join', topic })
    return frames
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

  return { runtime, watch, settle }
}

const listFrames = (frames: ServerFrame[]) =>
  frames.filter((frame) => frame.t === 'collection.changed' || frame.t === 'collection.invalidated')

describe('collection merges', () => {
  it('sends a mergeable list the entry that joined, and a shared list an invalidation', async () => {
    const { runtime, watch, settle } = build()
    const own = await watch(alice, `collection/${mine(alice)}`)
    const shared = await watch(alice, 'collection/connection.list')

    await runtime.invoke('connections.connect', { account: 'gmail' }, { principal: alice })
    await settle()

    expect(listFrames(own)).toEqual([
      {
        t: 'collection.changed',
        collection: mine(alice),
        added: [
          {
            resource: { type: 'connection', id: 'c1' },
            data: { id: 'c1', owner: 'alice', account: 'gmail', archived: false },
          },
        ],
      },
    ])
    expect(listFrames(shared)).toEqual([
      { t: 'collection.invalidated', collection: 'connection.list' },
    ])
  })

  it('carries the same entries back on the HTTP response', async () => {
    const { runtime } = build()
    const handle = createHttpHandler(runtime, { principal: () => alice })
    const response = await handle(
      new Request('http://test/api/actions/connections.connect', {
        method: 'POST',
        body: JSON.stringify({ account: 'gmail' }),
      }),
    )
    const body: unknown = await response.json()
    expect(body).toMatchObject({
      changes: expect.arrayContaining([
        {
          kind: 'collection',
          collection: mine(alice),
          added: [expect.objectContaining({ resource: { type: 'connection', id: 'c1' } })],
        },
        { kind: 'collection', collection: 'connection.list' },
      ]),
    })
  })

  it('sends a move between lists as a leave and a join', async () => {
    const { runtime, watch, settle } = build()
    await runtime.invoke('connections.connect', { account: 'gmail' }, { principal: alice })
    const own = await watch(alice, `collection/${mine(alice)}`)
    const archived = await watch(alice, `collection/${archive(alice)}`)

    await runtime.invoke('connections.archive', { id: 'c1' }, { principal: alice })
    await settle()

    expect(listFrames(own)).toEqual([
      {
        t: 'collection.changed',
        collection: mine(alice),
        removed: [{ type: 'connection', id: 'c1' }],
      },
    ])
    expect(listFrames(archived)).toEqual([
      expect.objectContaining({
        t: 'collection.changed',
        collection: archive(alice),
        added: [expect.objectContaining({ data: expect.objectContaining({ archived: true }) })],
      }),
    ])
  })

  it('sends a delete as a leave, and a record that joined and left within one call as nothing', async () => {
    const { runtime, watch, settle } = build()
    await runtime.invoke('connections.connect', { account: 'gmail' }, { principal: alice })
    const own = await watch(alice, `collection/${mine(alice)}`)

    await runtime.invoke('connections.flicker', { account: 'temp' }, { principal: alice })
    await runtime.invoke('connections.disconnect', { id: 'c1' }, { principal: alice })
    await settle()

    expect(listFrames(own)).toEqual([
      {
        t: 'collection.changed',
        collection: mine(alice),
        removed: [{ type: 'connection', id: 'c1' }],
      },
    ])
  })

  it('sends no entry from an invocation that failed', async () => {
    const { runtime, watch, settle } = build()
    const own = await watch(alice, `collection/${mine(alice)}`)

    await expect(
      runtime.invoke('connections.fails', { account: 'gmail' }, { principal: alice }),
    ).rejects.toMatchObject({ code: 'action_failed' })
    await settle()

    // What it touched is invalidated so readers re-read; nothing it wrote is sent as fact.
    expect(listFrames(own).filter((frame) => frame.t === 'collection.changed')).toEqual([])
  })

  it("keeps one person's entries off another person's list", async () => {
    const { runtime, watch, settle } = build()
    // Bob may not join Alice's list at all — the name is scoped and canWatch checks it.
    const prying = await watch(bob, `collection/${mine(alice)}`)
    expect(prying.at(-1)).toMatchObject({ t: 'error', code: 'forbidden' })
    const his = await watch(bob, `collection/${mine(bob)}`)

    await runtime.invoke('connections.connect', { account: 'gmail' }, { principal: alice })
    await settle()

    expect(listFrames(prying)).toEqual([])
    expect(listFrames(his)).toEqual([])
  })
})

describe('ChangeSet deltas', () => {
  const ref = { type: 'connection', id: 'c1' }

  it('sends no entry for a record deleted after it joined', () => {
    const changes = new ChangeSet()
    changes.updated(ref, { id: 'c1' })
    changes.joined('mine', ref)
    // Deleted through something that did not report leaving.
    changes.deleted(ref)

    expect(changes.changes().filter((change) => change.kind === 'collection')).toEqual([])
  })

  it('lets an invalidation of a list override a delta on it, in either order', () => {
    const first = new ChangeSet()
    first.updated(ref, { id: 'c1' })
    first.joined('mine', ref)
    first.invalidated('mine')

    const second = new ChangeSet()
    second.updated(ref, { id: 'c1' })
    second.invalidated('mine')
    second.joined('mine', ref)

    for (const changes of [first.changes(), second.changes()]) {
      expect(changes.filter((change) => change.kind === 'collection')).toEqual([
        { kind: 'collection', collection: 'mine' },
      ])
    }
  })
})
