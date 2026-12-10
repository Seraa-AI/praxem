import {
  createPraxem,
  defineApp,
  definePlugin,
  errors,
  memoryStorage,
  resourceStore,
  type ResourceStore,
} from '@praxem/core'
import { mcp } from '@praxem/mcp'
import { z } from 'zod'
import { NoteSchema, type Note } from './schema.ts'

/**
 * The app every example serves. Nothing here knows which host it runs in:
 * that is the whole point of the examples, which differ only in how they
 * mount this.
 */
export function createNotesApp() {
  // In memory, per app, so each example (and each test) starts empty.
  const rows = new Map<string, Note>()
  let next = 0

  const table: ResourceStore<Note, void, { title: string }, { title?: string; done?: boolean }> = {
    get: async (id) => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    create: async ({ title }) => {
      const note: Note = { id: `note_${++next}`, title, done: false, version: 1 }
      rows.set(note.id, note)
      return note
    },
    update: async (id, patch) => {
      const current = rows.get(id)
      if (!current) throw errors.notFound(`No note ${id}`)
      const note = { ...current, ...patch, version: current.version + 1 }
      rows.set(id, note)
      return note
    },
    delete: async (id) => void rows.delete(id),
  }

  const notes = definePlugin({
    id: 'notes',
    store: () => () => ({ notes: resourceStore('note', table, { serves: NoteSchema }) }),
    resources: (resource) => ({
      note: resource({
        schema: NoteSchema,
        resolve: async (ids, ctx) =>
          (await Promise.all(ids.map((id) => ctx.store.notes.get(id)))).filter(
            (note) => note !== null,
          ),
      }),
    }),
    actions: (action) => ({
      // Offered to outside agents too, through the MCP server `notesMcp` sets up.
      list: action({
        surfaces: ['ui', 'agent', 'mcp'],
        describe: 'List the notes.',
        effect: 'read',
        output: z.array(NoteSchema),
        returns: 'note',
        execute: (_input, ctx) => ctx.store.notes.list(),
      }),
      create: action({
        surfaces: ['ui', 'agent', 'mcp'],
        describe: 'Add a note.',
        input: z.object({ title: z.string().trim().min(1).max(200) }),
        output: NoteSchema,
        returns: 'note',
        execute: (input, ctx) => ctx.store.notes.create(input),
      }),
      toggle: action({
        input: z.object({ id: z.string() }),
        output: NoteSchema,
        returns: 'note',
        execute: async ({ id }, ctx) => {
          const note = await ctx.store.notes.get(id)
          if (!note) throw errors.notFound(`No note ${id}`)
          return ctx.store.notes.update(id, { done: !note.done })
        },
      }),
      remove: action({
        input: z.object({ id: z.string() }),
        execute: (input, ctx) => ctx.store.notes.delete(input.id),
      }),
    }),
  })

  // One demo identity. A real app resolves this from its session.
  return defineApp({ plugins: [notes], principal: () => ({ orgId: 'demo', userId: 'demo' }) })
}

export type NotesApp = ReturnType<typeof createNotesApp>

/** In memory throughout. A deployed app passes `storage: redis(url)` from `@praxem/redis`. */
export function createNotesPraxem() {
  return createPraxem({
    app: createNotesApp(),
    storage: memoryStorage(),
    singleton: false,
    mcp: notesMcp(),
  })
}

/**
 * The MCP server, served at /api/mcp: one `exec` tool over the actions whose
 * `surfaces` include 'mcp'. Demo auth only — whoever holds the token acts as
 * the demo user. A real app verifies an OAuth token in `authenticate`, may
 * answer `reauthorize` from `authorize`, and sets `resource` so clients can
 * sign in.
 */
export function notesMcp(token = 'dev-token') {
  return mcp({
    name: 'notes',
    authenticate: (request) =>
      request.headers.get('authorization') === `Bearer ${token}`
        ? { principal: { orgId: 'demo', userId: 'demo' }, token: null }
        : null,
  })
}

export { NoteSchema, type Note } from './schema.ts'
