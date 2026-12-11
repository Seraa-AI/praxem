import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import { ChangeSet, resourceStore, trackStores } from './store'
import type { Change } from './store'

const Entry = z.object({ id: z.string(), cents: z.number(), projectId: z.string() })
type Entry = z.infer<typeof Entry>

/** A table as a class would keep it, with a field only its own methods may touch. */
class EntryTable {
  readonly #rows: Entry[] = [
    { id: 'e1', cents: 100, projectId: 'p1' },
    { id: 'e2', cents: 200, projectId: 'p2' },
  ]
  async get(id: string) {
    return this.#rows.find((row) => row.id === id) ?? null
  }
  async list() {
    return this.#rows
  }
  async update(id: string, patch: Partial<Entry>) {
    const row = this.#rows.find((candidate) => candidate.id === id)
    if (!row) throw new Error(`no ${id}`)
    return Object.assign(row, patch)
  }
  async delete(id: string) {
    this.#rows.splice(
      this.#rows.findIndex((row) => row.id === id),
      1,
    )
  }
  async totalFor(projectId: string) {
    return this.#rows.filter((row) => row.projectId === projectId).reduce((n, r) => n + r.cents, 0)
  }
  async byProject(projectId: string) {
    return this.#rows.filter((row) => row.projectId === projectId)
  }
  /** A bulk write that, like most, says how many rows it touched rather than which. */
  async zeroProject(projectId: string) {
    const rows = this.#rows.filter((row) => row.projectId === projectId)
    for (const row of rows) row.cents = 0
    return rows.length
  }
  async dropProject(projectId: string) {
    const rows = this.#rows.filter((row) => row.projectId === projectId)
    for (const row of rows) this.#rows.splice(this.#rows.indexOf(row), 1)
    return rows
  }
}

function setup() {
  const table = new EntryTable()
  const entries = resourceStore('entry', table, {
    serves: Entry,
    collections: (row) => ['entry.list', `project:${row.projectId}`],
    mergeable: (name) => name.startsWith('project:'),
    writes: (store) => ({
      archive: (id: string) => store.update(id, { cents: 0 }),
      reprice: async (projectId: string, cents: number) => {
        const rows = await table.byProject(projectId)
        for (const row of rows) row.cents = cents
        return rows
      },
      zero: async (projectId: string) => {
        const rows = await store.byProject(projectId)
        await table.zeroProject(projectId)
        store.changed(...rows)
      },
      zeroAndList: async (projectId: string) => {
        await table.zeroProject(projectId)
        const rows = await store.byProject(projectId)
        store.changed(...rows)
        return rows
      },
      drop: async (projectId: string) => {
        store.removed(...(await table.dropProject(projectId)))
      },
      settle: async (id: string) => ({ ...(await store.update(id, { cents: 1 })), cents: 2 }),
      // Written through update, then moved by a write of its own.
      move: async (id: string, projectId: string) => ({
        ...(await store.update(id, { cents: 1 })),
        projectId,
      }),
    }),
  })
  const changeSet = new ChangeSet()
  const announced: Change[] = []
  changeSet.onCommit((change) => announced.push(change))
  const { entries: tracked } = trackStores({ entries }, changeSet)
  if (!tracked) throw new Error('no store')
  return { store: tracked, changeSet, announced }
}

describe("a store's own methods", () => {
  it('reach an action as reads, through the store, and publish nothing', async () => {
    const { store, changeSet } = setup()

    expect(await call(store, 'totalFor', 'p1')).toBe(100)
    expect(await call(store, 'byProject', 'p2')).toEqual([
      { id: 'e2', cents: 200, projectId: 'p2' },
    ])
    expect(changeSet.size).toBe(0)
  })

  it('read a field when asked for, and a getter only then', async () => {
    class Lazy extends EntryTable {
      readonly region = 'eu'
      #client: string | undefined
      get client() {
        if (!this.#client) throw new Error('not connected')
        return this.#client
      }
      override toString() {
        return 'entries'
      }
    }
    const entries = resourceStore('entry', new Lazy(), { serves: Entry })
    const { entries: store } = trackStores({ entries }, new ChangeSet())
    if (!store) throw new Error('no store')

    expect(await call(store, 'totalFor', 'p1')).toBe(100)
    expect(Reflect.get(store, 'region')).toBe('eu')
    expect(String(store)).toBe('entries')
  })

  it('are callable on a class store outside an action, as its writes are', async () => {
    const entries = resourceStore('entry', new EntryTable(), {
      serves: Entry,
      writes: (store) => ({ archive: (id: string) => store.update(id, { cents: 0 }) }),
    })

    expect(await entries.totalFor('p1')).toBe(100)
    expect(await entries.archive('e1')).toEqual({ id: 'e1', cents: 0, projectId: 'p1' })
  })

  it('are looked up when called, so a spy added after binding is the one called', async () => {
    const table = new EntryTable()
    const entries = resourceStore('entry', table, { serves: Entry })
    const { entries: tracked } = trackStores({ entries }, new ChangeSet())
    if (!tracked) throw new Error('no store')
    const spy = vi.spyOn(table, 'totalFor').mockResolvedValue(999)

    expect(await entries.totalFor('p1')).toBe(999)
    expect(await call(tracked, 'totalFor', 'p1')).toBe(999)
    expect(spy).toHaveBeenCalledTimes(2)
  })

  it('give the same function each time one is read', () => {
    const entries = resourceStore('entry', new EntryTable(), { serves: Entry })
    expect(entries.totalFor).toBe(entries.totalFor)
  })

  it("hand back what a getter returns as it is, and the store's own class", () => {
    const knex = Object.assign(() => 'query', { raw: () => 'raw' })
    class WithDb extends EntryTable {
      get db() {
        return knex
      }
    }
    const entries = resourceStore('entry', new WithDb(), { serves: Entry })

    expect(entries.db).toBe(knex)
    expect(entries.db.raw()).toBe('raw')
    expect(entries.constructor).toBe(WithDb)
  })

  it('call a write replaced after the store is wrapped, inside an action', async () => {
    const table = new EntryTable()
    const entries = resourceStore('entry', table, { serves: Entry })
    const { entries: tracked } = trackStores({ entries }, new ChangeSet())
    if (!tracked) throw new Error('no store')
    const spy = vi.spyOn(table, 'update')

    await call(tracked, 'update', 'e1', { cents: 5 })
    expect(spy).toHaveBeenCalledWith('e1', { cents: 5 })
  })

  it("run a getter on the store itself, so it reads the class's private fields", async () => {
    class Named extends EntryTable {
      readonly #name = 'entries'
      get name() {
        return this.#name
      }
    }
    const entries = resourceStore('entry', new Named(), { serves: Entry })
    const { entries: tracked } = trackStores({ entries }, new ChangeSet())
    if (!tracked) throw new Error('no store')

    expect(entries.name).toBe('entries')
    expect(Reflect.get(tracked, 'name')).toBe('entries')
  })
})

describe("a store's own writes", () => {
  it("publish the records they hand back, and read again every list they're in", async () => {
    const { store, changeSet } = setup()
    await call(store, 'reprice', 'p1', 7)

    expect(changeSet.changes()).toEqual([
      {
        kind: 'updated',
        ref: { type: 'entry', id: 'e1' },
        data: { id: 'e1', cents: 7, projectId: 'p1' },
      },
      { kind: 'collection', collection: 'entry.list' },
      { kind: 'collection', collection: 'project:p1' },
    ])
  })

  it('publish a record they wrote through update once, as update tracked it', async () => {
    const { store, announced } = setup()
    await call(store, 'archive', 'e1')

    expect(announced.filter((change) => change.kind === 'updated')).toHaveLength(1)
  })

  it('name the records a bulk write changed without handing them back', async () => {
    const { store, changeSet } = setup()
    await call(store, 'zero', 'p2')

    expect(changeSet.changes()).toContainEqual({
      kind: 'updated',
      ref: { type: 'entry', id: 'e2' },
      data: { id: 'e2', cents: 0, projectId: 'p2' },
    })
  })

  it('publish a record they named and also hand back once', async () => {
    const { store, announced } = setup()
    await call(store, 'zeroAndList', 'p2')

    expect(announced.filter((change) => change.kind === 'updated')).toHaveLength(1)
  })

  it('publish the later value of a record they wrote through update', async () => {
    const { store, changeSet } = setup()
    await call(store, 'settle', 'e1')

    expect(changeSet.changes()).toContainEqual({
      kind: 'updated',
      ref: { type: 'entry', id: 'e1' },
      data: { id: 'e1', cents: 2, projectId: 'p1' },
    })
  })

  it('move a record they wrote through update to the lists it is in now', async () => {
    const { store, changeSet } = setup()
    await call(store, 'move', 'e1', 'p9')

    expect(changeSet.changes()).toEqual(
      expect.arrayContaining([
        { kind: 'collection', collection: 'project:p1', removed: [{ type: 'entry', id: 'e1' }] },
        {
          kind: 'collection',
          collection: 'project:p9',
          added: [
            { ref: { type: 'entry', id: 'e1' }, data: { id: 'e1', cents: 1, projectId: 'p9' } },
          ],
        },
      ]),
    )
  })

  it('publish a record they failed to delete and then changed', async () => {
    class Referenced extends EntryTable {
      override async delete(_id: string): Promise<void> {
        throw new Error('still referenced')
      }
    }
    const table = new Referenced()
    const entries = resourceStore('entry', table, {
      serves: Entry,
      writes: (store) => ({
        retire: async (id: string) => {
          try {
            await store.delete(id)
          } catch {
            return table.update(id, { cents: 0 })
          }
        },
      }),
    })
    const changeSet = new ChangeSet()
    const { entries: store } = trackStores({ entries }, changeSet)
    if (!store) throw new Error('no store')
    await call(store, 'retire', 'e1')

    expect(changeSet.changes()).toContainEqual({
      kind: 'updated',
      ref: { type: 'entry', id: 'e1' },
      data: { id: 'e1', cents: 0, projectId: 'p1' },
    })
  })

  it('name the records they deleted, which leave their lists', async () => {
    const { store, changeSet } = setup()
    await call(store, 'drop', 'p2')

    expect(changeSet.changes()).toEqual([
      { kind: 'deleted', ref: { type: 'entry', id: 'e2' } },
      { kind: 'collection', collection: 'entry.list' },
      { kind: 'collection', collection: 'project:p2', removed: [{ type: 'entry', id: 'e2' }] },
    ])
  })

  it('refuse a record handed back without its key', async () => {
    const table = new EntryTable()
    const entries = resourceStore('entry', table, {
      serves: Entry,
      key: 'uuid',
      writes: (store) => ({
        archive: (id: string) => table.update(id, { cents: 0 }),
        drop: async (projectId: string) => {
          store.removed(...(await table.dropProject(projectId)))
        },
      }),
    })
    const { entries: store } = trackStores({ entries }, new ChangeSet())
    if (!store) throw new Error('no store')

    await expect(call(store, 'archive', 'e1')).rejects.toThrow(
      'A "entry" store write handed back or named a record without its "uuid".',
    )
    await expect(call(store, 'drop', 'p2')).rejects.toThrow(
      'A "entry" store write handed back or named a record without its "uuid".',
    )
  })

  it("can't take the name of a method the store has", () => {
    expect(() =>
      resourceStore('entry', new EntryTable(), {
        serves: Entry,
        writes: (store) => ({ totalFor: (id: string) => store.update(id, {}) }),
      }),
    ).toThrow('The "entry" store can\'t name a write "totalFor", the name of a store method.')
  })

  it("can't take the name of a write the store left out", () => {
    const table = new EntryTable()
    expect(() =>
      resourceStore(
        'entry',
        { get: (id: string) => table.get(id), list: () => table.list() },
        {
          serves: Entry,
          writes: () => ({ create: async () => null }),
        },
      ),
    ).toThrow('The "entry" store can\'t name a write "create", the name of a store method.')
  })
})

describe('an action', () => {
  it("calls a store's own reads and writes, typed, and its writes are published", async () => {
    const ledger = definePlugin({
      id: 'ledger',
      store: () => () => ({
        entries: resourceStore('entry', new EntryTable(), {
          serves: Entry,
          writes: (store) => ({ archive: (id: string) => store.update(id, { cents: 0 }) }),
        }),
      }),
      actions: (action) => ({
        total: action({
          effect: 'read',
          input: z.object({ projectId: z.string() }),
          execute: ({ projectId }, ctx) => ctx.store.entries.totalFor(projectId),
        }),
        archive: action({
          input: z.object({ id: z.string() }),
          execute: async ({ id }, ctx) => {
            await ctx.store.entries.archive(id)
          },
        }),
      }),
    })
    const runtime = createRuntime({
      app: defineApp({ plugins: [ledger] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })
    const principal = { orgId: 'acme', userId: 'ana' }

    const read = await runtime.invoke('ledger.total', { projectId: 'p1' }, { principal })
    expect(read.output).toBe(100)
    const write = await runtime.invoke('ledger.archive', { id: 'e1' }, { principal })
    expect(write.changes).toContainEqual(
      expect.objectContaining({ kind: 'updated', ref: { type: 'entry', id: 'e1' } }),
    )
  })
})

/** Calls a method of an untyped tracked store, as an action's typed one would. */
function call(store: object, name: string, ...args: unknown[]): Promise<unknown> {
  const method: unknown = Reflect.get(store, name)
  if (typeof method !== 'function') throw new Error(`no ${name}`)
  const result: unknown = method(...args)
  return Promise.resolve(result)
}
