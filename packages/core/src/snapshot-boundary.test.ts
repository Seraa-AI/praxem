import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { ServerFrame } from '@praxem/protocol'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import { createSession } from './session'
import { resourceStore } from './store'
import { createThreadRuntime } from './thread-runtime'

const principal = { orgId: 'org_1', userId: 'u1' }
const NoteSchema = z.object({ id: z.string(), title: z.string(), version: z.number() })
type Note = z.infer<typeof NoteSchema>

function build() {
  const rows = new Map<string, Note>([['n1', { id: 'n1', title: 'first', version: 1 }]])
  const notes = definePlugin({
    id: 'notes',
    store: () => () => ({
      notes: resourceStore<typeof NoteSchema, Note>(
        'note',
        {
          get: async (id) => rows.get(id) ?? null,
          list: async () => [...rows.values()],
          create: async (data) => data,
          update: async (id, patch) => {
            const row = rows.get(id)
            if (!row) throw new Error('missing')
            const next = { ...row, ...patch, version: row.version + 1 }
            rows.set(id, next)
            return next
          },
          delete: async () => undefined,
        },
        { serves: NoteSchema },
      ),
    }),
    resources: (resource) => ({
      note: resource({
        schema: NoteSchema,
        resolve: async (ids) => ids.flatMap((id) => rows.get(id) ?? []),
      }),
    }),
    actions: (action) => ({
      rename: action({
        input: z.object({ title: z.string() }),
        output: NoteSchema,
        execute: (input, ctx) => ctx.store.notes.update('n1', { title: input.title }),
      }),
    }),
  })
  const runtime = createRuntime({
    app: defineApp({ plugins: [notes] }),
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    log: silentSink,
  })
  return { runtime, threads: createThreadRuntime(runtime) }
}

describe('joining a record', () => {
  it('delivers a write made between the read and the join', async () => {
    const { runtime, threads } = build()
    // The client's HTTP read.
    const read = await runtime.resolve('note', ['n1'], { principal })
    expect(read.items).toEqual([{ id: 'n1', title: 'first', version: 1 }])

    // A write while nobody is subscribed: its projection reaches no one.
    await runtime.invoke('notes.rename', { title: 'second' }, { principal })

    const frames: ServerFrame[] = []
    const session = createSession({ runtime, threads, principal, send: (f) => frames.push(f) })
    await session.handle({ t: 'topic.join', topic: 'resource/note/n1' })

    expect(frames).toEqual([
      {
        t: 'resource.updated',
        resource: { type: 'note', id: 'n1' },
        data: { id: 'n1', title: 'second', version: 2 },
        version: 2,
      },
      { t: 'topic.ready', topic: 'resource/note/n1' },
    ])
  })

  it('sends the snapshot before live frames that arrived during the join', async () => {
    const { runtime, threads } = build()
    const frames: ServerFrame[] = []
    const session = createSession({ runtime, threads, principal, send: (f) => frames.push(f) })
    const joining = session.handle({ t: 'topic.join', topic: 'resource/note/n1' })
    await runtime.invoke('notes.rename', { title: 'during' }, { principal })
    await joining
    await new Promise((resolve) => setTimeout(resolve, 5))

    const versions = frames.flatMap((f) => (f.t === 'resource.updated' ? [f.version] : []))
    // Never newer-then-older: the client's version guard needs them in order or versioned.
    expect(frames.findIndex((f) => f.t === 'topic.ready')).toBeGreaterThan(0)
    expect(versions.at(-1)).toBe(2)
  })
})
