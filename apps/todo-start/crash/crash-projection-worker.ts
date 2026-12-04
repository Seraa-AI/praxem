/**
 * One worker for the projection-recovery harness. See `crash-projection.ts`.
 *
 * `deaf` mode wraps the real Redis backplane so `publish` never resolves. The
 * store write commits, the outcome is accepted, the projection intent is
 * appended — and delivery is still in flight, which is exactly the window the
 * scenario is about. Everything else is the real thing.
 */
import '../src/server/env'
import { consoleSink, createPraxem, defineApp, definePlugin, resourceStore } from '@praxem/core'
import type { Backplane, ResourceStore, StoreFactory } from '@praxem/core'
import { redis as redisStorage } from '@praxem/redis'
import { z } from 'zod'
import Redis from 'ioredis'

const name = process.env.WORKER_NAME ?? '?'
const mode = process.env.WORKER_MODE ?? 'normal'
const REDIS_URL = process.env.REDIS_URL!
const NOTE_ID = process.env.NOTE_ID!

const NoteSchema = z.object({ id: z.string(), title: z.string(), version: z.number() })
type Note = z.infer<typeof NoteSchema>

// The note itself lives in Redis so both workers see the same row, and so the
// harness can assert the outcome committed even though its process is gone.
const rows = new Redis(REDIS_URL, { maxRetriesPerRequest: null })
const NOTE_KEY = `${process.env.NAMESPACE}:note`
const COMMITTED_KEY = `${process.env.NAMESPACE}:committed`

const notes: ResourceStore<Note, unknown, { title: string }, Partial<Note>> = {
  async get() {
    const raw = await rows.get(NOTE_KEY)
    return raw ? (JSON.parse(raw) as Note) : null
  },
  async list() {
    const raw = await rows.get(NOTE_KEY)
    return raw ? [JSON.parse(raw) as Note] : []
  },
  async create(data) {
    const note: Note = { id: NOTE_ID, title: data.title, version: 1 }
    await rows.set(NOTE_KEY, JSON.stringify(note))
    await rows.set(COMMITTED_KEY, '1')
    return note
  },
  async update(_id, patch) {
    const current = (JSON.parse((await rows.get(NOTE_KEY))!) ?? {}) as Note
    const next = { ...current, ...patch, version: current.version + 1 }
    await rows.set(NOTE_KEY, JSON.stringify(next))
    return next
  },
  async delete() {
    await rows.del(NOTE_KEY)
  },
}

const store: StoreFactory<{ notes: typeof notes }> = () => ({
  notes: resourceStore('note', notes, { serves: NoteSchema }),
})

const plugin = definePlugin({
  id: 'notes',
  store: () => store,
  resources: (resource) => ({ note: resource({ schema: NoteSchema, key: 'id' }) }),
  actions: (action) => ({
    create: action({
      effect: 'mutate',
      returns: 'note',
      execute: async (_input, ctx) => {
        const note = await ctx.store.notes.create({ title: 'stranded' })
        ctx.log.info('note.committed', 'the outcome is committed and the intent recorded')
        return { note }
      },
    }),
  }),
})

const storage = redisStorage(REDIS_URL, { namespace: process.env.NAMESPACE! })

/** Accepts the publish and never answers. What an unresponsive Redis looks like. */
function deafen(backplane: Backplane): Backplane {
  return {
    ...backplane,
    publish: () => new Promise<void>(() => {}),
  }
}

const praxem = createPraxem({
  app: defineApp({ plugins: [plugin] }),
  storage: mode === 'deaf' ? { ...storage, backplane: deafen(storage.backplane) } : storage,
  // Short, so worker B notices the stranded record quickly.
  projectionRetryMs: 1_000,
  singleton: false,
  log: consoleSink({ level: 'info' }),
})

await praxem.start()
praxem.log.info('worker.up', `worker ${name} started`, { worker: name, mode })

if (mode === 'deaf') {
  // Never resolves: `deliver()` is waiting on a publish that will not answer.
  await praxem.runtime.invoke('notes.create', {}, { principal: { orgId: 'o', userId: 'u' } })
} else {
  // Nothing to do but stay alive and let projection retries drain what the
  // dead process left behind.
  await new Promise<void>(() => {})
}
