import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { ServerFrame } from '@praxem/protocol'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import type { Principal } from './context'
import type { Guard } from './guard'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import { createSession } from './session'
import { resourceStore } from './store'
import { createThreadRuntime } from './thread-runtime'

const alice: Principal = { orgId: 'org_a', userId: 'alice' }
const bob: Principal = { orgId: 'org_a', userId: 'bob' }
const mallory: Principal = { orgId: 'org_b', userId: 'mallory' }
const anonymous: Principal = { orgId: 'org_a' }

const NoteSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  author: z.string(),
  private: z.boolean(),
  parentId: z.string().optional(),
  title: z.string(),
})
type Note = z.infer<typeof NoteSchema>

const signedIn: Guard = ({ principal }) => principal.userId !== undefined

function build() {
  const rows: Note[] = [
    { id: 'n1', orgId: 'org_a', author: 'alice', private: false, title: 'Brief' },
    { id: 'n2', orgId: 'org_a', author: 'alice', private: true, title: 'Draft' },
    { id: 'n3', orgId: 'org_a', author: 'alice', private: false, parentId: 'n1', title: 'Step' },
  ]

  // Scoped by organization in the store, the way a real one is: a record from
  // another tenant is not missing from the result by policy, it is never read.
  const notesOf = (orgId: string) =>
    resourceStore<typeof NoteSchema, Note>(
      'note',
      {
        get: async (id) => rows.find((row) => row.id === id && row.orgId === orgId) ?? null,
        list: async () => rows.filter((row) => row.orgId === orgId),
        create: async (data) => {
          rows.push(data)
          return data
        },
        update: async (id, patch) => {
          const row = rows.find((candidate) => candidate.id === id && candidate.orgId === orgId)
          if (!row) throw new Error(`no note ${id}`)
          Object.assign(row, patch)
          return row
        },
        delete: async () => undefined,
      },
      { serves: NoteSchema },
    )

  const notes = definePlugin({
    id: 'notes',
    guards: [signedIn],
    store:
      () =>
      ({ principal }) => ({ notes: notesOf(principal.orgId) }),
    resources: (resource) => ({
      note: resource({
        schema: NoteSchema,
        list: async (_input, ctx) => ({ items: await ctx.store.notes.list() }),
        resolve: async (ids, ctx) =>
          (await ctx.store.notes.list()).filter((note) => ids.includes(note.id)),
        // Private notes are their author's.
        canRead: (note, ctx) => !note.private || note.author === ctx.principal.userId,
        collections: {
          owns: (name) => name.startsWith('notes.of:'),
          // A note's children are watchable by whoever may read the note.
          canWatch: async ({ name }, ctx) =>
            (await ctx.store.notes.get(name.slice('notes.of:'.length))) !== null,
        },
      }),
      // No `resolve`: nothing can say whether a caller may see one.
      audit: resource({ schema: z.object({ id: z.string() }) }),
    }),
    actions: (action) => ({
      rename: action({
        input: z.object({ id: z.string(), title: z.string() }),
        output: NoteSchema,
        execute: (input, ctx) => ctx.store.notes.update(input.id, { title: input.title }),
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

  /** A socket session for this principal, recording what it is sent. */
  const sessionFor = (principal: Principal) => {
    const frames: ServerFrame[] = []
    const session = createSession({
      runtime,
      threads,
      principal,
      send: (frame) => frames.push(frame),
    })
    const join = async (topic: string) => {
      await session.handle({ t: 'topic.join', topic })
      const last = frames.at(-1)
      return last?.t === 'topic.ready' ? 'joined' : last?.t === 'error' ? last.code : 'nothing'
    }
    return { frames, join }
  }

  return { runtime, sessionFor }
}

describe('resource topics', () => {
  it('admits exactly those resolve would hand the record to', async () => {
    const { sessionFor } = build()
    expect(await sessionFor(alice).join('resource/note/n1')).toBe('joined')
    expect(await sessionFor(bob).join('resource/note/n1')).toBe('joined')
    // Another tenant: the store never reads it, so neither may the socket.
    expect(await sessionFor(mallory).join('resource/note/n1')).toBe('forbidden')
    // The plugin's guards cover the topic as they cover a read.
    expect(await sessionFor(anonymous).join('resource/note/n1')).toBe('forbidden')
  })

  it('sends a refused caller nothing the record later does', async () => {
    const { runtime, sessionFor } = build()
    const watching = sessionFor(alice)
    const prying = sessionFor(mallory)
    await watching.join('resource/note/n1')
    await prying.join('resource/note/n1')

    await runtime.invoke('notes.rename', { id: 'n1', title: 'Brief v2' }, { principal: alice })

    expect(watching.frames).toContainEqual(
      expect.objectContaining({
        t: 'resource.updated',
        data: expect.objectContaining({ title: 'Brief v2' }),
      }),
    )
    expect(prying.frames.filter((frame) => frame.t === 'resource.updated')).toEqual([])
  })

  it('applies canRead to the socket and to HTTP reads alike', async () => {
    const { runtime, sessionFor } = build()
    expect(await sessionFor(alice).join('resource/note/n2')).toBe('joined')
    expect(await sessionFor(bob).join('resource/note/n2')).toBe('forbidden')

    const resolved = await runtime.resolve('note', ['n1', 'n2'], { principal: bob })
    expect(resolved.items).toEqual([expect.objectContaining({ id: 'n1' })])
    const listed = await runtime.list('note', {}, { principal: bob })
    expect(listed.items.map((item) => (item as Note).id)).toEqual(['n1', 'n3'])
    expect(listed.resources.map((envelope) => envelope.id)).toEqual(['n1', 'n3'])
  })

  it('refuses a type that cannot resolve, and one that does not exist', async () => {
    const { sessionFor } = build()
    expect(await sessionFor(alice).join('resource/audit/a1')).toBe('forbidden')
    expect(await sessionFor(alice).join('resource/ghost/g1')).toBe('forbidden')
    // Nothing exists under that id, for anyone.
    expect(await sessionFor(alice).join('resource/note/n404')).toBe('forbidden')
  })
})

describe('collection topics', () => {
  it("admits a type's own list to whoever its guards admit", async () => {
    const { sessionFor } = build()
    expect(await sessionFor(alice).join('collection/note.list')).toBe('joined')
    expect(await sessionFor(anonymous).join('collection/note.list')).toBe('forbidden')
  })

  it('asks the owning type about a list it declared', async () => {
    const { sessionFor } = build()
    expect(await sessionFor(bob).join('collection/notes.of:n1')).toBe('joined')
    // The parent is another tenant's, so its children are too.
    expect(await sessionFor(mallory).join('collection/notes.of:n1')).toBe('forbidden')
  })

  it('refuses a list no resource owns rather than guessing', async () => {
    const { sessionFor } = build()
    expect(await sessionFor(alice).join('collection/payroll.list')).toBe('forbidden')
  })
})

describe('what canObserve does not decide', () => {
  it('treats a resolver failure as a fault, not a refusal', async () => {
    const { runtime } = build()
    const broken = createRuntime({
      app: defineApp({
        plugins: [
          definePlugin({
            id: 'flaky',
            resources: (resource) => ({
              flake: resource({
                schema: z.object({ id: z.string() }),
                resolve: () => {
                  throw new Error('database unavailable')
                },
              }),
            }),
          }),
        ],
      }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })
    await expect(broken.canObserve(alice, 'resource/flake/f1')).rejects.toThrow(
      'database unavailable',
    )
    // A name no declaration claims is refused; see custom-topics.test.ts.
    expect(await runtime.canObserve(mallory, 'presence/room-1')).toBe(false)
  })
})
