import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { announcements } from './announce'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { createMemoryTransactionalOutbox } from './outbox'
import type { Principal } from './context'
import type { Guard } from './guard'
import { createHttpHandler } from './http'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime, errors } from './runtime'
import type { DependsOnDeclaration } from './index'
import { resourceStore } from './store'
import { defineTopic } from './topics'

const alice: Principal = { orgId: 'org_a', userId: 'alice' }
const outsider: Principal = { orgId: 'org_b', userId: 'olga' }
const blocked: Principal = { orgId: 'org_a', userId: 'blocked' }

const EntrySchema = z.object({ id: z.string(), cents: z.number(), projectId: z.string() })
type Entry = z.infer<typeof EntrySchema>

const PROJECT_ENTRIES = /^project:[a-z0-9]+:entries$/
const projectEntries = (projectId: string) => `project:${projectId}:entries`

/** Who may list entries: anyone but `blocked`. */
const listers: Guard = ({ principal }) => principal.userId !== 'blocked'

function build(
  options: {
    dependsOn?: DependsOnDeclaration<undefined>
    projection?: 'on-commit'
    transactional?: boolean
  } = {},
) {
  /** Released by the test, to hold `repriceInSteps` between its two writes. */
  let paused = () => {}
  const pause = new Promise<void>((resolve) => {
    paused = resolve
  })
  let reachedPause = () => {}
  const atPause = new Promise<void>((resolve) => {
    reachedPause = resolve
  })
  const rows: Entry[] = [{ id: 'e1', cents: 100, projectId: 'p1' }]
  const entries = resourceStore<typeof EntrySchema, Entry, void, Omit<Entry, 'id'>>(
    'entry',
    {
      get: async (id) => rows.find((row) => row.id === id) ?? null,
      list: async () => rows,
      create: async (data) => {
        const row = { ...data, id: `e${rows.length + 1}` }
        rows.push(row)
        return row
      },
      update: async (id, patch) => {
        const row = rows.find((candidate) => candidate.id === id)
        if (!row) throw errors.notFound(id)
        Object.assign(row, patch)
        return row
      },
      delete: async () => {},
    },
    { serves: EntrySchema, collections: (row) => ['entry.list', projectEntries(row.projectId)] },
  )

  const ledger = definePlugin({
    id: 'ledger',
    guards: [listers],
    store: () => () => ({ entries }),
    resources: (resource) => ({
      entry: resource({
        schema: EntrySchema,
        collections: { owns: (name) => PROJECT_ENTRIES.test(name) },
        resolve: async (ids, ctx) =>
          (await ctx.store.entries.list()).filter((row) => ids.includes(row.id)),
      }),
    }),
    actions: (action) => ({
      total: action({
        effect: 'read',
        dependsOn: options.dependsOn ?? ['entry'],
        output: z.number(),
        execute: async (_input, ctx) =>
          (await ctx.store.entries.list()).reduce((sum, row) => sum + row.cents, 0),
      }),
      projectTotal: action({
        effect: 'read',
        input: z.object({ projectId: z.string() }),
        dependsOn: ({ projectId }) => [projectEntries(projectId), 'entry'],
        output: z.number(),
        execute: async ({ projectId }, ctx) =>
          (await ctx.store.entries.list())
            .filter((row) => row.projectId === projectId)
            .reduce((sum, row) => sum + row.cents, 0),
      }),
      misnamed: action({
        effect: 'read',
        input: z.object({ name: z.string() }),
        dependsOn: ({ name }) => [name],
        execute: () => 0,
      }),
      reprice: action({
        input: z.object({ cents: z.number() }),
        execute: async ({ cents }, ctx) => {
          // Two writes to one type: one type change, not two.
          await ctx.store.entries.update('e1', { cents })
          await ctx.store.entries.create({ cents, projectId: 'p1' })
        },
      }),
      repriceInSteps: action({
        execute: async (_input, ctx) => {
          await ctx.store.entries.update('e1', { cents: 1 })
          reachedPause()
          await pause
          await ctx.store.entries.create({ cents: 50, projectId: 'p1' })
        },
      }),
      repriceThenFail: action({
        execute: async (_input, ctx) => {
          await ctx.store.entries.update('e1', { cents: 1 })
          throw errors.conflict('changed underneath')
        },
      }),
    }),
  })

  const backplane = createMemoryBackplane()
  const runtime = createRuntime({
    app: defineApp({ plugins: [ledger] }),
    backplane,
    threads: createMemoryThreadStore(),
    log: silentSink,
    ...(options.projection ? { projection: options.projection } : {}),
    ...(options.transactional
      ? (() => {
          const memory = createMemoryTransactionalOutbox()
          return { outbox: memory.outbox, transactions: memory.transactions }
        })()
      : {}),
  })
  const heard: Array<{ topic: string; t: string }> = []
  const watch = (topic: string) =>
    backplane.subscribe(topic, (frame) => void heard.push({ topic, t: frame.t }))
  return { runtime, heard, watch, ledger, atPause, release: () => paused() }
}

describe('a read that declares what it depends on', () => {
  it('returns the topics its changes are announced on', async () => {
    const { runtime } = build()
    const { depends } = await runtime.invoke('ledger.total', undefined, { principal: alice })

    expect(depends).toEqual([{ topic: 'changes/entry/org_a', type: 'entry' }])
  })

  it('names them from its input, and collections by their topic', async () => {
    const { runtime } = build()
    const { depends } = await runtime.invoke(
      'ledger.projectTotal',
      { projectId: 'p1' },
      { principal: alice },
    )

    expect(depends).toEqual([
      { topic: 'collection/project:p1:entries', collection: 'project:p1:entries' },
      { topic: 'changes/entry/org_a', type: 'entry' },
    ])
  })

  it('sends them over HTTP with the result', async () => {
    const { runtime } = build()
    const handle = createHttpHandler(runtime, { principal: () => alice })
    const response = await handle(
      new Request('http://app.test/api/actions/ledger.total', { method: 'POST' }),
    )

    expect(await response.json()).toMatchObject({
      data: 100,
      depends: [{ topic: 'changes/entry/org_a', type: 'entry' }],
    })
  })

  it('refuses a mutation to a caller that repeats its calls, before it runs', async () => {
    const { runtime } = build()
    const handle = createHttpHandler(runtime, { principal: () => alice })
    const post = (id: string, readOnly: boolean) =>
      handle(
        new Request(`http://app.test/api/actions/${id}`, {
          method: 'POST',
          headers: readOnly ? { 'praxem-read-only': '1' } : {},
          body: JSON.stringify({ cents: 9 }),
        }),
      )

    const refused = await post('ledger.reprice', true)
    expect(refused.status).toBe(400)
    const { output } = await runtime.invoke('ledger.total', undefined, { principal: alice })
    expect(output).toBe(100)
    expect((await post('ledger.total', true)).status).toBe(200)
    expect((await post('ledger.reprice', false)).status).toBe(200)
  })

  it('refuses at creation a name nothing would announce', () => {
    expect(() => build({ dependsOn: ['entry', 'nothing.here'] })).toThrow(
      /"ledger.total" depends on "nothing.here"/,
    )
  })

  it('refuses a name from its input that nothing would announce', async () => {
    const { runtime } = build()
    const failure = runtime.invoke(
      'ledger.misnamed',
      { name: 'nothing.here' },
      { principal: alice },
    )

    // A fault in the app, not the caller: logged in full, sent as a generic failure.
    await expect(failure).rejects.toMatchObject({
      code: 'action_failed',
      cause: { message: expect.stringMatching(/depends on "nothing.here"/) },
    })
  })

  it('refuses dependsOn on an action that is not a read', () => {
    const plugin = definePlugin({
      id: 'p',
      actions: (action) => ({ write: action({ dependsOn: [], execute: () => {} }) }),
    })

    expect(() =>
      createRuntime({
        app: defineApp({ plugins: [plugin] }),
        backplane: createMemoryBackplane(),
        threads: createMemoryThreadStore(),
        log: silentSink,
      }),
    ).toThrow(/"p.write" declares `dependsOn`, but it is not a read/)
  })
})

describe('type changes', () => {
  it('go out once per type a write touched, to the writer organization', async () => {
    const { runtime, heard, watch } = build()
    await watch('changes/entry/org_a')
    await watch('changes/entry/org_b')
    await runtime.invoke('ledger.reprice', { cents: 5 }, { principal: alice })
    await runtime.drainProjections()

    expect(heard).toEqual([{ topic: 'changes/entry/org_a', t: 'type.changed' }])
  })

  it('go out once per type when changes land as they are made, into a transactional outbox', async () => {
    const { runtime, heard, watch } = build({ projection: 'on-commit', transactional: true })
    await watch('changes/entry/org_a')
    await runtime.invoke('ledger.reprice', { cents: 5 }, { principal: alice })
    await runtime.drainProjections()

    expect(heard).toEqual([{ topic: 'changes/entry/org_a', t: 'type.changed' }])
  })

  it('go out again for a later write when an earlier one may already have been delivered', async () => {
    const { runtime, heard, watch, atPause, release } = build({ projection: 'on-commit' })
    await watch('changes/entry/org_a')
    const running = runtime.invoke('ledger.repriceInSteps', undefined, { principal: alice })
    await atPause
    // Another request's drain, while this action is between its writes.
    await runtime.drainProjections()
    release()
    await running
    await runtime.drainProjections()

    expect(heard).toEqual([
      { topic: 'changes/entry/org_a', t: 'type.changed' },
      { topic: 'changes/entry/org_a', t: 'type.changed' },
    ])
  })

  it('go out when a write fails after changing records', async () => {
    const { runtime, heard, watch } = build()
    await watch('changes/entry/org_a')
    await expect(
      runtime.invoke('ledger.repriceThenFail', undefined, { principal: alice }),
    ).rejects.toThrow('changed underneath')
    await runtime.drainProjections()

    expect(heard).toEqual([{ topic: 'changes/entry/org_a', t: 'type.changed' }])
  })

  it('go out for an announced record when its organization is named', async () => {
    const { runtime, heard, watch } = build()
    await watch('changes/entry/org_a')
    await runtime.announce([
      { resource: { type: 'entry', id: 'e1' } },
      { resource: { type: 'entry', id: 'e1' }, orgId: 'org_a' },
    ])
    await runtime.drainProjections()

    expect(heard).toEqual([{ topic: 'changes/entry/org_a', t: 'type.changed' }])
    expect(
      new Set(announcements([{ resource: { type: 'a', id: '1' }, orgId: 'o' }]).map((r) => r.id))
        .size,
    ).toBe(2)
  })

  it('may be watched by whoever may list the type, in its organization', async () => {
    const { runtime } = build()

    expect(await runtime.canObserve(alice, 'changes/entry/org_a')).toBe(true)
    expect(await runtime.canObserve(outsider, 'changes/entry/org_a')).toBe(false)
    expect(await runtime.canObserve(blocked, 'changes/entry/org_a')).toBe(false)
    expect(await runtime.canObserve(alice, 'changes/nothing/org_a')).toBe(false)
  })

  it("leave an app's own topic of the same shape to the app", async () => {
    const audit = definePlugin({
      id: 'audit',
      topics: {
        log: defineTopic({
          key: () => 'changes/audit/org_a',
          parse: (topic) => topic === 'changes/audit/org_a',
          access: () => true,
        }),
      },
    })
    const runtime = createRuntime({
      app: defineApp({ plugins: [audit] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })

    expect(await runtime.canObserve(alice, 'changes/audit/org_a')).toBe(true)
  })
})
