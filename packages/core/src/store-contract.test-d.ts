/**
 * Type-level acceptance for the store/resource relationship. Checked by
 * `tsc --noEmit` during `pnpm typecheck`; vitest ignores it (the name is
 * `.test-d.ts`, not `.test.ts`).
 *
 * Every negative is a `@ts-expect-error`, which falsifies itself: the moment a
 * narrow store stops being rejected, the directive becomes unused and the build
 * fails.
 *
 * The rule under test, in one line: **a store must be total over the resource
 * it serves.** The row may be wider — that is the normal case, and the reason
 * this is not "does the schema match the database". It may never be narrower.
 *
 * Each case is written twice, inline and through a generic helper. That is not
 * padding. The first mechanism tried for this — tying `Stores` and `Resources`
 * at `definePlugin` — fired for a store written inline and silently passed for
 * the identical store returned by a helper, because the two halves arrived from
 * two different properties and `Stores` quietly fell back to its default. A
 * check that depends on how the expression was written is worse than no check,
 * so both forms are asserted here to keep that from coming back.
 */
import { z } from 'zod'
import { resourceStore } from './store'
import type { ResourceStore } from './store'
import type { OwnWrites, StoreWrite, WriteResult, WritingStore } from './index'

const NoteSchema = z.object({
  id: z.string(),
  title: z.string(),
  createdAt: z.string(),
})

interface CompleteNote {
  id: string
  title: string
  createdAt: string
}

/** A row as it actually lives: wider than the resource, on purpose. */
interface NoteRow extends CompleteNote {
  /** Never reaches a client, and the resource schema does not mention it. */
  embedding: number[]
  deletedAt: string | null
}

/** What a summary store would return — and what must not compile. */
interface NoteSummary {
  id: string
  title: string
}

/** Builds an implementation whose entity type comes from a type parameter. */
declare function implFor<T>(sample: T): ResourceStore<T, unknown, T, Partial<T>>

// A store producing exactly the resource is total over it.
resourceStore('note', implFor({} as CompleteNote), { serves: NoteSchema })

// A row carrying columns the schema never mentions still satisfies it. This is
// the case the rule exists to permit: embeddings, soft-delete flags and lock
// tokens belong in the row and must never reach a client.
resourceStore('note', implFor({} as NoteRow), { serves: NoteSchema })

// @ts-expect-error a summary store cannot produce a complete note
resourceStore('note', implFor({} as NoteSummary), { serves: NoteSchema })

// The same cases again from a plain object literal rather than a generic
// helper, because the check must not depend on how the implementation was
// expressed — that is exactly how the first attempt at this rule failed.
const completeImpl = {
  get: async () => ({}) as CompleteNote,
  list: async () => [] as CompleteNote[],
  create: async () => ({}) as CompleteNote,
  update: async () => ({}) as CompleteNote,
  delete: async () => {},
}

const summaryImpl = {
  get: async () => ({}) as NoteSummary,
  list: async () => [] as NoteSummary[],
  create: async () => ({}) as NoteSummary,
  update: async () => ({}) as NoteSummary,
  delete: async () => {},
}

resourceStore('note', completeImpl, { serves: NoteSchema })

// @ts-expect-error a summary store cannot produce a complete note, however it was written
resourceStore('note', summaryImpl, { serves: NoteSchema })

// ---------------------------------------------------------------------------
// A plugin's store declares the services it needs, and the app must open them.
// ---------------------------------------------------------------------------

import { defineApp, definePlugin } from './plugin'
import { defineService } from './service'
import type { Service } from './service'

const db = defineService({ name: 'prisma', kind: 'database', start: () => ({ query: () => 1 }) })
const mail = defineService({ name: 'ses', start: () => ({ send: () => undefined }) })

const notesPlugin = definePlugin({
  id: 'notes',
  // The annotation is the declaration: this plugin needs a `db`, and nothing
  // else about the application is visible to it.
  store: (services: { db: Service<{ query: () => number }> }) => {
    void services.db
    return () => ({ notes: implFor({} as CompleteNote) })
  },
})

/** A plugin that needs nothing takes nothing. */
const sessionPlugin = definePlugin({ id: 'session' })

defineApp({ plugins: [notesPlugin, sessionPlugin], services: { db, mail } })
defineApp({ plugins: [sessionPlugin], services: {} })
defineApp({ plugins: [sessionPlugin] })

defineApp({
  plugins: [notesPlugin],
  // @ts-expect-error the app opens no `db`, which this plugin's store needs
  services: { mail },
})

defineApp({
  plugins: [notesPlugin],
  // @ts-expect-error `db` is here, but it is not the service this plugin needs
  services: { db: mail },
})

// @ts-expect-error a plugin needs `db` and the app opens nothing at all
defineApp({ plugins: [notesPlugin] })

// A store implements the writes it supports, and the bound store keeps exactly
// those. Calling a write it left out is a compile error, not a runtime throw.
const files = resourceStore(
  'note',
  { get: async () => ({}) as NoteRow | null, list: async () => [] as NoteRow[] },
  { serves: NoteSchema },
)
void files.list()
// @ts-expect-error a read-only store has no update
void files.update('n1', {})

const log = resourceStore(
  'note',
  {
    get: async () => ({}) as CompleteNote | null,
    list: async () => [] as CompleteNote[],
    create: async (input: { title: string }) => ({ ...input, id: 'n1', createdAt: '' }),
  },
  { serves: NoteSchema },
)
void log.create({ title: 'appended' })
// @ts-expect-error create keeps its own input type
void log.create({ heading: 'x' })
// @ts-expect-error an append-only store has no delete
void log.delete('n1')

const summaryReads = { get: async () => ({}) as NoteSummary | null, list: async () => [] }
// @ts-expect-error leaving writes out doesn't excuse a store from serving every field
resourceStore('note', summaryReads, { serves: NoteSchema })

// A store with every write still types as it always did.
const complete = resourceStore('note', implFor({} as CompleteNote), { serves: NoteSchema })
void complete.update('n1', { title: 'renamed' })
void complete.delete('n1')

// ---------------------------------------------------------------------------
// A store's own methods: reads on the store, writes in `writes`.
// ---------------------------------------------------------------------------

class NoteTable {
  async get(_id: string): Promise<NoteRow | null> {
    return null
  }
  async list(): Promise<NoteRow[]> {
    return []
  }
  async create(input: { title: string }): Promise<NoteRow> {
    return { ...input, id: 'n1', createdAt: '', embedding: [], deletedAt: null }
  }
  async update(_id: string, _patch: Partial<NoteRow>): Promise<NoteRow> {
    return this.create({ title: '' })
  }
  async delete(_id: string): Promise<void> {}
  async byTitle(title: string): Promise<NoteRow[]> {
    void title
    return []
  }
}

const notes = resourceStore('note', new NoteTable(), {
  serves: NoteSchema,
  writes: (store) => ({
    archive: (id: string) => store.update(id, { deletedAt: 'now' }),
    retitleAll: async (title: string) => {
      const rows = await store.byTitle(title)
      store.changed(...rows)
    },
  }),
})
// A class's own methods survive binding, typed, as does every write.
void notes.byTitle('x')
void notes.archive('n1')
void notes.retitleAll('x')
// @ts-expect-error a write keeps its own parameters
void notes.archive(1)

resourceStore('note', new NoteTable(), {
  serves: NoteSchema,
  // @ts-expect-error a write hands back the records it wrote, not something else
  writes: () => ({ count: async () => 3 }),
})

const appendOnly = resourceStore(
  'note',
  {
    get: async (): Promise<CompleteNote | null> => null,
    list: async (): Promise<CompleteNote[]> => [],
    create: async (input: { title: string }) => ({ ...input, id: 'n1', createdAt: '' }),
  },
  {
    serves: NoteSchema,
    writes: (store) => ({
      copyAll: async () => {
        const all = await store.list()
        return Promise.all(all.map((note) => store.create({ title: note.title })))
      },
      // @ts-expect-error a store without update gives its writes none
      rename: (id: string) => store.update(id, {}),
    }),
  },
)
void appendOnly.copyAll()

// The vocabulary of a store's own writes is exported.
const written: WriteResult<NoteRow> = null
const write: StoreWrite<NoteRow> = async () => written
void ({ names: ['write'], make: () => ({ write }) } satisfies OwnWrites)

// A write kept in a helper names the store it is given.
const archiveVia = (store: WritingStore<NoteTable, NoteRow>, id: string) =>
  store.update(id, { deletedAt: 'now' })
resourceStore('note', new NoteTable(), {
  serves: NoteSchema,
  writes: (store) => ({ archive: (id: string) => archiveVia(store, id) }),
})

// Given its types explicitly, a store's writes are still checked.
resourceStore<typeof NoteSchema, NoteRow>('note', new NoteTable(), {
  serves: NoteSchema,
  // @ts-expect-error a write hands back the records it wrote, not something else
  writes: () => ({ count: async () => 3 }),
})
