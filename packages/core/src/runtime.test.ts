import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { ServerFrame } from '@praxem/protocol'
import { defineAction } from './action'
import { createMemoryBackplane, createMemoryThreadStore, isClientBound } from './backplane'
import type { Backplane } from './backplane'
import { createMemoryIdempotencyStore, type IdempotencyStore } from './idempotency'
import type { Job, Runner } from './jobs'
import { selectResume } from './resume'
import { createSession } from './session'
import { scope, type Middleware } from './middleware'
import { createContextProvider, threadContext, type ExecutionMeta } from './context'
import { definePart } from './part'
import { defineApp, definePlugin } from './plugin'
import { defineResource } from './resource'
import { createHttpHandler } from './http'
import { silentSink } from './logger'
import type { LogRecord } from './logger'
import { createPraxem, memoryStorage, type Storage } from './praxem'
import { spreadIf } from './optional'
import { textStream, type TextChunk } from './stream'
import { createMemoryOutbox } from './outbox'
import {
  createRuntime,
  DEFAULT_INVOCATION_LEASE_MS,
  isTerminal,
  retryAfterOf,
  RuntimeError,
  type Runtime,
  type RuntimeOptions,
} from './runtime'
import { resourceStore, type ResourceStore } from './store'
import { createThreadRuntime } from './thread-runtime'
import { createMemoryTransactionRunner } from './transaction'
import type { ThreadStore } from './thread'

const NoteSchema = z.object({ id: z.string(), title: z.string(), status: z.string() })
type Note = z.infer<typeof NoteSchema>

const parts = {
  progress: definePart({ schema: z.object({ step: z.number() }) }),
}

// Persisted outside the factory: the runtime builds stores per invocation, so
// a factory-local Map would give every call its own empty database.
const notes = new Map<string, Note>()
let counter = 0

function createNoteStore() {
  const impl: ResourceStore<Note, unknown, { title: string }, Partial<Note>> = {
    async get(id) {
      return notes.get(id) ?? null
    },
    async list() {
      return [...notes.values()]
    },
    async create(data) {
      const note: Note = { id: `note_${++counter}`, title: data.title, status: 'pending' }
      notes.set(note.id, note)
      return note
    },
    async update(id, patch) {
      const current = notes.get(id)
      if (!current) throw new Error(`No note ${id}`)
      const next = { ...current, ...patch }
      notes.set(id, next)
      return next
    },
    async delete(id) {
      notes.delete(id)
    },
  }

  return { notes: resourceStore('note', impl, { serves: NoteSchema }) }
}

/** What each turn was given as history, recorded by the fixture's reply. */
const historySeen: Array<{ question: string; history: string[] }> = []

/** Every operation permitted. Real policies are the point of the type. */
const allowAll = {
  read: () => true,
  participate: () => true,
  stop: () => true,
}

/** Stands in for any inference stack — the runtime never learns what it is. */
const inference = createContextProvider(() => ({
  steps: async function* () {
    yield 1
    yield 2
  },
}))

function buildApp(runner?: Runner) {
  const plugin = definePlugin({
    id: 'notes',
    store: () => createNoteStore,
    resources: (resource) => ({
      note: resource({
        schema: NoteSchema,
        key: 'id',
        list: async (input, ctx) => {
          const all = await ctx.store.notes.list()
          const query = input.query?.toLowerCase()
          const matched = query
            ? all.filter((note: Note) => note.title.toLowerCase().includes(query))
            : all
          const offset = input.cursor ? Number(input.cursor) : 0
          const limit = input.limit ?? 20
          const page = matched.slice(offset, offset + limit)
          return {
            items: page,
            ...(offset + limit < matched.length ? { nextCursor: String(offset + limit) } : {}),
          }
        },
        resolve: async (ids, ctx) => {
          const found = await Promise.all(ids.map((id) => ctx.store.notes.get(id)))
          return found.filter((note): note is Note => note !== null)
        },
      }),
    }),
    parts,
    // `action` already knows this plugin's stores; `with` adds the rest.
    actions: (action) => ({
      list: action({
        describe: 'Every note.',
        effect: 'read',
        input: z.object({ status: z.string().optional() }).optional(),
        output: z.array(NoteSchema),
        returns: 'note',
        execute: (_input, ctx) => ctx.store.notes.list(),
      }),
      create: action({
        input: z.object({ title: z.string().min(1) }),
        output: z.object({ note: NoteSchema }),
        returns: { note: 'note' },
        execute: async (input, ctx) => ({ note: await ctx.store.notes.create(input) }),
      }),
      run: action.with(threadContext(parts)).with(inference)({
        describe: 'Work through a note, reporting progress.',
        input: z.object({ id: z.string() }),
        execute: async (input, ctx) => {
          await ctx.store.notes.update(input.id, { status: 'running' })
          for await (const step of ctx.steps()) {
            await ctx.thread.write(parts.progress({ step }))
          }
          return ctx.store.notes.update(input.id, { status: 'done' })
        },
      }),
      boom: action({
        input: z.object({ id: z.string() }),
        execute: async () => {
          throw new Error('nope')
        },
      }),
      // A read that fails. Nothing to repair afterwards, however it failed.
      peek: action({
        effect: 'read',
        input: z.object({ id: z.string() }),
        execute: async () => {
          throw new Error('unavailable')
        },
      }),
      // Writes, then fails — the shape of every "mark it failed and rethrow"
      // handler, including the Todo app's.
      markThenFail: action({
        input: z.object({ id: z.string() }),
        execute: async (input, ctx) => {
          await ctx.store.notes.update(input.id, { status: 'failed' })
          throw new Error('nope')
        },
      }),
      // Runs until the invocation's signal is aborted — how a turn that is
      // still in flight is held still long enough to be cancelled.
      forever: action.with(threadContext(parts))({
        execute: async (_input, ctx) => {
          await ctx.thread.write(parts.progress({ step: 1 }))
          await new Promise((_resolve, reject) => {
            if (ctx.signal.aborted) {
              reject(ctx.signal.reason)
              return
            }
            ctx.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
          return { done: true }
        },
      }),
      // What answers a message carrying no command. An ordinary action, which
      // is the whole point: it is validated, wrapped and committed like any
      // other.
      reply: action.with(threadContext(parts))({
        input: z.object({ text: z.string() }),
        execute: async (input, ctx) => {
          historySeen.push({
            question: input.text,
            history: (await ctx.transcript()).map((message) => message.text),
          })
          await ctx.thread.text(`heard: ${input.text}`)
          return { answered: true }
        },
      }),
    }),
    threads: (thread, plugin) => ({
      conversation: thread({
        describe: 'Open-ended conversation about notes.',
        parts: [plugin.parts.progress],
        messages: { action: plugin.actions.reply },
        access: allowAll,
      }),
    }),
  })

  return defineApp({ plugins: [plugin], ...(runner ? { runners: { background: runner } } : {}) })
}

/**
 * A one-action app whose body reports when it has started and blocks until told.
 *
 * For the tests that need a request key to be *held* while a second call
 * contends for it. Timing a sleep between the two calls is not enough: nothing
 * orders the two `begin` writes, so the call meant to contend can win the claim
 * and the call meant to hold it becomes the refused one. The body only runs
 * after the claim is written, so waiting for it to start is proof rather than a
 * guess.
 */
function holding(options: Partial<RuntimeOptions> = {}): {
  runtime: Runtime
  started: Promise<void>
  release: () => void
} {
  let announce = (): void => {}
  let release = (): void => {}
  const started = new Promise<void>((resolve) => {
    announce = resolve
  })
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })

  const plugin = definePlugin({
    id: 'held',
    actions: (action) => ({
      run: action({
        execute: async () => {
          announce()
          await blocked
          return { ran: true }
        },
      }),
    }),
  })

  return {
    runtime: createRuntime({
      app: defineApp({ plugins: [plugin] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      idempotency: createMemoryIdempotencyStore(),
      log: silentSink,
      ...options,
    }),
    started,
    release,
  }
}

function setup(options: Partial<RuntimeOptions> = {}): {
  runtime: Runtime
  frames: Array<[string, ServerFrame]>
} {
  const backplane = createMemoryBackplane()
  const frames: Array<[string, ServerFrame]> = []
  const recording = {
    publish: async (topic: string, frame: ServerFrame) => {
      frames.push([topic, frame])
      await backplane.publish(topic, frame)
    },
    subscribe: backplane.subscribe.bind(backplane),
  }

  const runtime = createRuntime({
    app: buildApp(),
    backplane: recording,
    threads: createMemoryThreadStore(),
    log: silentSink,
    // Rollback is real here rather than simulated: the fixture's state is a
    // Map, so a snapshot is a copy and a restore puts it back. Without a runner
    // a failed action would leave its writes behind, which is the thing under
    // test.
    transactions: createMemoryTransactionRunner({
      snapshot: () => new Map(notes),
      restore: (snapshot) => {
        notes.clear()
        for (const [id, note] of snapshot as Map<string, Note>) notes.set(id, note)
      },
    }),
    ...options,
  })

  return { runtime, frames }
}

const principal = { orgId: 'test' }

beforeEach(() => {
  notes.clear()
  counter = 0
})

describe('actions', () => {
  it('namespaces ids and reports each action effect, defaulting to mutate', async () => {
    const { runtime } = setup()
    expect(await runtime.manifest(principal)).toEqual([
      { id: 'notes.list', describe: 'Every note.', effect: 'read' },
      { id: 'notes.create', describe: undefined, effect: 'mutate' },
      { id: 'notes.run', describe: 'Work through a note, reporting progress.', effect: 'mutate' },
      { id: 'notes.boom', describe: undefined, effect: 'mutate' },
      { id: 'notes.peek', describe: undefined, effect: 'read' },
      { id: 'notes.markThenFail', describe: undefined, effect: 'mutate' },
      { id: 'notes.forever', describe: undefined, effect: 'mutate' },
      { id: 'notes.reply', describe: undefined, effect: 'mutate' },
    ])
  })

  it('validates input before the action runs', async () => {
    const { runtime } = setup()
    await expect(runtime.invoke('notes.create', { title: '' }, { principal })).rejects.toThrow(
      /title/,
    )
  })

  it('rejects unknown actions', async () => {
    const { runtime } = setup()
    await expect(runtime.invoke('notes.nope', {}, { principal })).rejects.toThrow(/Unknown action/)
  })
})

describe('discovery', () => {
  it('searches, pages, and returns envelopes', async () => {
    const { runtime } = setup()
    for (const title of ['alpha one', 'alpha two', 'beta']) {
      await runtime.invoke('notes.create', { title }, { principal })
    }

    const all = await runtime.list('note', {}, { principal })
    expect(all.items).toHaveLength(3)
    expect(all.resources.map((envelope) => envelope.id)).toEqual(['note_1', 'note_2', 'note_3'])

    const matching = await runtime.list('note', { query: 'alpha' }, { principal })
    expect(matching.items).toHaveLength(2)

    const firstPage = await runtime.list('note', { limit: 2 }, { principal })
    expect(firstPage.items).toHaveLength(2)
    expect(firstPage.nextCursor).toBe('2')

    const secondPage = await runtime.list('note', { limit: 2, cursor: '2' }, { principal })
    expect(secondPage.items).toHaveLength(1)
    expect(secondPage.nextCursor).toBeUndefined()
  })

  it('resolves by identity and omits what it cannot find', async () => {
    const { runtime } = setup()
    await runtime.invoke('notes.create', { title: 'x' }, { principal })

    const found = await runtime.resolve('note', ['note_1', 'note_missing'], { principal })
    expect(found.items).toHaveLength(1)
    expect(found.resources[0]?.id).toBe('note_1')
  })

  it('says a resource is not searchable rather than returning an empty page', async () => {
    const app = defineApp({
      plugins: [
        definePlugin({
          id: 'plain',
          resources: { thing: defineResource({ schema: NoteSchema, key: 'id' }) },
        }),
      ],
    })
    const runtime = createRuntime({
      app,
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })

    await expect(runtime.list('thing', {}, { principal })).rejects.toThrow(/not searchable/)
    await expect(runtime.list('nope', {}, { principal })).rejects.toThrow(/Unknown resource/)
  })
})

describe('resource envelopes', () => {
  it('lifts a whole-output resource, with its version', async () => {
    const { runtime } = setup()
    await runtime.invoke('notes.create', { title: 'first' }, { principal })

    const result = await runtime.invoke('notes.list', undefined, { principal })
    expect(result.resources).toEqual([{ type: 'note', id: 'note_1', data: expect.any(Object) }])
  })

  it('lifts named output properties', async () => {
    const { runtime } = setup()
    const result = await runtime.invoke('notes.create', { title: 'x' }, { principal })

    expect(result.resources).toEqual([
      { type: 'note', id: 'note_1', data: { id: 'note_1', title: 'x', status: 'pending' } },
    ])
  })

  it('extracts nothing when an action declares no returns', async () => {
    const { runtime } = setup()
    await runtime.invoke('notes.create', { title: 'x' }, { principal })
    const result = await runtime.invoke('notes.run', { id: 'note_1' }, { principal })

    // notes.run mutates and reports through the ChangeSet, but declares no
    // returns, so nothing is lifted out of its output.
    expect(result.resources).toEqual([])
    expect(result.changes.length).toBeGreaterThan(0)
  })

  it('refuses at boot when returns names a resource that does not exist', () => {
    expect(() =>
      defineApp({
        plugins: [
          definePlugin({
            id: 'typo',
            resources: (resource) => ({
              note: resource({
                schema: NoteSchema,
                key: 'id',
                list: async (input, ctx) => {
                  const all = await ctx.store.notes.list()
                  const query = input.query?.toLowerCase()
                  const matched = query
                    ? all.filter((note: Note) => note.title.toLowerCase().includes(query))
                    : all
                  const offset = input.cursor ? Number(input.cursor) : 0
                  const limit = input.limit ?? 20
                  const page = matched.slice(offset, offset + limit)
                  return {
                    items: page,
                    ...(offset + limit < matched.length
                      ? { nextCursor: String(offset + limit) }
                      : {}),
                  }
                },
                resolve: async (ids, ctx) => {
                  const found = await Promise.all(ids.map((id) => ctx.store.notes.get(id)))
                  return found.filter((note): note is Note => note !== null)
                },
              }),
            }),
            actions: {
              read: defineAction({
                effect: 'read',
                output: NoteSchema,
                returns: 'notes',
                execute: () => ({ id: '1', title: 't', status: 'p' }),
              }),
            },
          }),
        ],
      }),
    ).toThrow(/declares returns: "notes", which is not a resource/)
  })
})

describe('output schemas', () => {
  it('warns once at construction about actions with no output schema', () => {
    const records: LogRecord[] = []
    setup({ log: (record) => records.push(record) })

    const unchecked = records.filter((record) => record.event === 'runtime.unchecked-output')
    expect(unchecked).toHaveLength(1)

    // Named in a field rather than spliced into the sentence, so a collector can
    // group on them instead of parsing prose.
    const named = unchecked[0]!.fields['actionIds'] as string[]
    expect(named).toContain('notes.run')
    expect(named).toContain('notes.boom')
    // These two declare output, so they must not be named.
    expect(named).not.toContain('notes.list')
    expect(named).not.toContain('notes.create')
  })

  it('throws when a read returns something its schema rejects', async () => {
    const app = defineApp({
      plugins: [
        definePlugin({
          id: 'bad',
          actions: {
            read: defineAction({
              effect: 'read',
              output: z.object({ ok: z.boolean() }),
              execute: () => ({ ok: 'not a boolean' }) as never,
            }),
          },
        }),
      ],
    })

    const runtime = createRuntime({
      app,
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })

    await expect(runtime.invoke('bad.read', undefined, { principal })).rejects.toThrow(
      /Invalid output from "bad.read"/,
    )
  })

  it('reports but does not discard a mutation that already committed', async () => {
    const warnings: string[] = []
    const app = defineApp({
      plugins: [
        definePlugin({
          id: 'bad',
          actions: {
            write: defineAction({
              output: z.object({ ok: z.boolean() }),
              execute: () => ({ ok: 'not a boolean' }) as never,
            }),
          },
        }),
      ],
    })

    const runtime = createRuntime({
      app,
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: (record) => warnings.push(record.message),
    })

    // The write already happened; failing the caller would lose more than it
    // protects, so the result comes back and the problem is reported.
    await expect(runtime.invoke('bad.write', undefined, { principal })).resolves.toMatchObject({
      output: { ok: 'not a boolean' },
    })
    expect(warnings.some((message) => message.includes('already committed'))).toBe(true)
  })
})

describe('http handler', () => {
  it('treats a null body as no input, so optional schemas accept it', async () => {
    const { runtime } = setup()
    const handle = createHttpHandler(runtime, { principal: () => principal })

    const response = await handle(
      new Request('http://localhost/api/actions/notes.list', { method: 'POST', body: 'null' }),
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ data: [] })
  })

  it('returns the changes an action produced, so an HTTP-only client stays in sync', async () => {
    const { runtime } = setup()
    const handle = createHttpHandler(runtime, { principal: () => principal })

    const response = await handle(
      new Request('http://localhost/api/actions/notes.create', {
        method: 'POST',
        body: JSON.stringify({ title: 'x' }),
      }),
    )

    const body = (await response.json()) as { changes: Array<{ kind: string }> }
    expect(body.changes.map((change) => change.kind)).toEqual(['updated', 'collection'])
  })

  it('tells the caller whether repeating a refused request could help', async () => {
    const { runtime } = setup({ idempotency: createMemoryIdempotencyStore() })
    const handle = createHttpHandler(runtime, { principal: () => principal })

    const post = (body: unknown) =>
      handle(
        new Request('http://localhost/api/actions/notes.create', {
          method: 'POST',
          headers: { 'idempotency-key': 'wire' },
          body: JSON.stringify(body),
        }),
      )

    await post({ title: 'first' })
    const refused = await post({ title: 'second' })
    const invalid = await handle(
      new Request('http://localhost/api/actions/notes.create', {
        method: 'POST',
        body: JSON.stringify({ title: 42 }),
      }),
    )

    // A caller with no socket and a retry loop is the whole audience for this:
    // the status is 409 either way, so without the flag it cannot tell a key it
    // must stop reusing from one it should simply wait for.
    expect(refused.status).toBe(409)
    await expect(refused.json()).resolves.toMatchObject({
      error: { code: 'conflict', retryable: false },
    })
    // A terminal refusal has nothing to wait for, so it must not arrive with a
    // header telling a client to come back.
    expect(refused.headers.get('retry-after')).toBeNull()
    await expect(invalid.json()).resolves.toMatchObject({
      error: { code: 'validation_failed', retryable: false },
    })
  })

  it('omits retryability rather than guessing when the action itself threw', async () => {
    const { runtime } = setup()
    const handle = createHttpHandler(runtime, { principal: () => principal })

    const response = await handle(
      new Request('http://localhost/api/actions/notes.boom', {
        method: 'POST',
        body: JSON.stringify({ id: 'x' }),
      }),
    )

    // Absent, not `true` and not `false`. A caller reading it missing keeps the
    // policy it already had, which is the only answer that cannot be wrong.
    const body = (await response.json()) as { error: Record<string, unknown> }
    expect(body.error.code).toBe('action_failed')
    expect('retryable' in body.error).toBe(false)
    expect('retryAfterMs' in body.error).toBe(false)
  })

  it('answers a contended key with Retry-After as well as the body', async () => {
    const { runtime, started, release } = holding({ invocationLeaseMs: 4_500 })
    const handle = createHttpHandler(runtime, { principal: () => principal })
    const post = () =>
      handle(
        new Request('http://localhost/api/actions/held.run', {
          method: 'POST',
          headers: { 'idempotency-key': 'held' },
          body: 'null',
        }),
      )

    const first = post()
    await started
    const refused = await post()
    release()
    await first

    // Rounded up to whole seconds, because that is the only thing the header can
    // carry, and up rather than down so the advice never points at a moment the
    // claim is still held.
    expect(refused.status).toBe(409)
    expect(refused.headers.get('retry-after')).toBe('5')
    await expect(refused.json()).resolves.toMatchObject({
      error: { retryable: true, retryAfterMs: 4_500 },
    })
  })
})

describe('projection', () => {
  it('carries the resource version, read from where the resource declares it', async () => {
    const { runtime, frames } = setup()
    await runtime.invoke('notes.create', { title: 'first' }, { principal })
    await runtime.drainProjections()

    const updated = frames.find(([, frame]) => frame.t === 'resource.updated')?.[1]
    // NoteSchema has no version or updatedAt field, so there is nothing to read.
    expect(updated).toMatchObject({ t: 'resource.updated' })
    expect(updated && 'version' in updated ? updated.version : undefined).toBeUndefined()
  })

  it('publishes a resource snapshot and invalidates its collection on create', async () => {
    const { runtime, frames } = setup()
    await runtime.invoke('notes.create', { title: 'first' }, { principal })
    await runtime.drainProjections()

    expect(frames.map(([topic, frame]) => `${frame.t} ${topic}`)).toEqual([
      'resource.updated resource/note/note_1',
      'collection.invalidated collection/note.list',
      'type.changed changes/note/test',
    ])
  })

  it('holds changes until the invocation succeeds, by default', async () => {
    const { runtime, frames } = setup()
    const created = await runtime.invoke<{ note: Note }>(
      'notes.create',
      { title: 'x' },
      { principal },
    )
    await runtime.drainProjections()
    frames.length = 0

    await runtime.invoke('notes.run', { id: created.output.note.id }, { principal })
    await runtime.drainProjections()

    // The intermediate `running` never escapes: it belonged to an invocation
    // that had not yet committed to it. Execution state lives in the thread.
    const statuses = frames
      .filter(([, frame]) => frame.t === 'resource.updated')
      .map(([, frame]) => (frame.t === 'resource.updated' ? (frame.data as Note).status : ''))
    expect(statuses).toEqual(['done'])
  })

  it('publishes each mutation as it commits when asked to', async () => {
    const { runtime, frames } = setup({ projection: 'on-commit' })
    const created = await runtime.invoke<{ note: Note }>(
      'notes.create',
      { title: 'x' },
      { principal },
    )
    await runtime.drainProjections()
    frames.length = 0

    await runtime.invoke('notes.run', { id: created.output.note.id }, { principal })
    await runtime.drainProjections()

    const statuses = frames
      .filter(([, frame]) => frame.t === 'resource.updated')
      .map(([, frame]) => (frame.t === 'resource.updated' ? (frame.data as Note).status : ''))
    expect(statuses).toEqual(['running', 'done'])
  })

  it('publishes nothing when an action fails without touching a store', async () => {
    const { runtime, frames } = setup()
    await expect(
      runtime.invoke('notes.boom', { id: 'note_1' }, { principal }),
    ).rejects.toMatchObject({ code: 'action_failed', cause: new Error('nope') })
    expect(frames).toEqual([])
  })
})

describe('middleware', () => {
  const trace: string[] = []
  beforeEach(() => {
    trace.length = 0
  })

  const label =
    (name: string): Middleware<any> =>
    async (ctx, next) => {
      trace.push(`${name}:before:${ctx.invocation.id}`)
      const result = await next()
      trace.push(`${name}:after:${ctx.invocation.id}`)
      return result
    }

  it('runs host, then app, then plugin, then action, wrapping the work', async () => {
    const plugin = definePlugin({
      id: 'guarded',
      middleware: [label('plugin')],
      actions: {
        run: defineAction({
          use: [label('action')],
          output: z.literal('done'),
          execute: () => {
            trace.push('execute')
            return 'done' as const
          },
        }),
      },
    })

    const runtime = createRuntime({
      app: defineApp({ plugins: [plugin], middleware: [label('app')] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      middleware: [label('host')],
      log: silentSink,
    })

    await runtime.invoke('guarded.run', undefined, { principal })

    expect(trace).toEqual([
      'host:before:guarded.run',
      'app:before:guarded.run',
      'plugin:before:guarded.run',
      'action:before:guarded.run',
      'execute',
      'action:after:guarded.run',
      'plugin:after:guarded.run',
      'app:after:guarded.run',
      'host:after:guarded.run',
    ])
  })

  it('stops the work when a check throws, and nothing is written', async () => {
    const denyWrites: Middleware<any> = async (ctx, next) => {
      if (ctx.invocation.effect === 'mutate') {
        throw new RuntimeError('unauthorized', 'read-only principal')
      }
      return next()
    }

    const { runtime, frames } = setup({ middleware: [denyWrites] })

    await expect(runtime.invoke('notes.create', { title: 'x' }, { principal })).rejects.toThrow(
      /read-only principal/,
    )
    await runtime.drainProjections()

    expect(frames).toEqual([])
    const all = await runtime.list('note', {}, { principal })
    expect(all.items).toEqual([])
  })

  it('guards discovery, not only actions', async () => {
    const seen: string[] = []
    const audit: Middleware<any> = async (ctx, next) => {
      seen.push(`${ctx.invocation.kind}:${ctx.invocation.id}`)
      return next()
    }

    const { runtime } = setup({ middleware: [audit] })
    await runtime.invoke('notes.create', { title: 'x' }, { principal })
    await runtime.list('note', { query: 'x' }, { principal })
    await runtime.resolve('note', ['note_1'], { principal })

    expect(seen).toEqual(['action:notes.create', 'discovery:note.list', 'discovery:note.resolve'])
  })

  it('can see the input and replace the result', async () => {
    const cached: Middleware<any> = async (ctx, next) => {
      const input = ctx.input as { title?: string } | undefined
      if (input?.title === 'cached')
        return { note: { id: 'from-cache', title: 'cached', status: 'x' } }
      return next()
    }

    const { runtime } = setup({ middleware: [cached] })
    const result = await runtime.invoke<{ note: Note }>(
      'notes.create',
      { title: 'cached' },
      { principal },
    )

    expect(result.output.note.id).toBe('from-cache')
    // Short-circuited, so nothing was stored.
    expect((await runtime.list('note', {}, { principal })).items).toEqual([])
  })

  it('scopes a rule to some plugins without opting each one in', async () => {
    const requireSession: Middleware<any> = async (ctx, next) => {
      if (!ctx.principal.userId) throw new RuntimeError('unauthorized', 'needs a session')
      return next()
    }

    const sessions = definePlugin({
      id: 'session',
      actions: {
        whoami: defineAction({
          effect: 'read',
          output: z.object({ orgId: z.string() }),
          execute: (_input, ctx) => ({ orgId: ctx.principal.orgId }),
        }),
      },
    })

    const runtime = createRuntime({
      app: defineApp({
        plugins: [
          sessions,
          definePlugin({
            id: 'notes',
            store: () => createNoteStore,
            resources: (resource) => ({
              note: resource({
                schema: NoteSchema,
                key: 'id',
                list: async (_input, ctx) => ({ items: await ctx.store.notes.list() }),
              }),
            }),
          }),
        ],
        // The rule every plugin is behind, except the one that would have to be
        // reachable in order to sign in.
        middleware: [scope(requireSession, { except: [sessions] })],
      }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })

    const anonymous = { orgId: 'test' }

    // Exempt: reachable with no session.
    await expect(
      runtime.invoke('session.whoami', undefined, { principal: anonymous }),
    ).resolves.toBeDefined()

    // Everything else is protected without being opted in, which is what keeps
    // a plugin added next month from arriving unguarded.
    await expect(runtime.list('note', {}, { principal: anonymous })).rejects.toThrow(
      /needs a session/,
    )
    await expect(
      runtime.invoke('session.whoami', undefined, { principal: { orgId: 'test', userId: 'u1' } }),
    ).resolves.toBeDefined()
  })

  it('refuses at boot when a scope names a plugin that is not installed', () => {
    const orphan = definePlugin({ id: 'removed-last-week' })
    const passthrough: Middleware<any> = (_ctx, next) => next()

    expect(() =>
      defineApp({
        plugins: [definePlugin({ id: 'kept' })],
        // A rename or a removal leaves an exemption that silently covers
        // nothing, which is worse than an error nobody can miss.
        middleware: [scope(passthrough, { except: [orphan] })],
      }),
    ).toThrow(/scoped to plugin "removed-last-week", which is not in this app/)
  })

  it('sees the plugin store, so an ownership check can load what it guards', async () => {
    const mustExist: Middleware<{ store: ReturnType<typeof createNoteStore> }> = async (
      ctx,
      next,
    ) => {
      const input = ctx.input as { id?: string } | undefined
      if (input?.id && !(await ctx.store.notes.get(input.id))) {
        throw new RuntimeError('not_found', `No note ${input.id}`)
      }
      return next()
    }

    const plugin = definePlugin({
      id: 'owned',
      store: () => createNoteStore,
      middleware: [mustExist],
      actions: (action) => ({
        touch: action({
          input: z.object({ id: z.string() }),
          output: NoteSchema,
          execute: async (input, ctx) => {
            const note = await ctx.store.notes.get(input.id)
            if (!note) throw new Error('unreachable: middleware already checked')
            return note
          },
        }),
      }),
    })

    const runtime = createRuntime({
      app: defineApp({ plugins: [plugin] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })

    await expect(runtime.invoke('owned.touch', { id: 'missing' }, { principal })).rejects.toThrow(
      /No note missing/,
    )
  })
})

describe('threads', () => {
  it('reports the first write discarded outside a thread', async () => {
    const records: LogRecord[] = []
    const { runtime } = setup({ log: (record) => records.push(record) })

    const created = await runtime.invoke<{ note: Note }>(
      'notes.create',
      { title: 'x' },
      { principal },
    )

    // Same action, no thread binding — a cron, a job, or a button that called
    // the action directly instead of sending it through a thread.
    await runtime.invoke('notes.run', { id: created.output.note.id }, { principal })

    const discarded = records.filter((record) => record.event === 'thread.write-discarded')
    expect(discarded).toHaveLength(1)
    // The action is bound context now rather than a prefix spliced onto the
    // sentence, which is what lets this line be tied to the invocation that
    // produced it instead of only read.
    expect(discarded[0]!.fields['actionId']).toBe('notes.run')
    expect(discarded[0]!.fields['invocationId']).toEqual(expect.any(String))
  })
})

describe('commit semantics', () => {
  it('rolls a failed action back, so state and subscribers cannot disagree', async () => {
    const { runtime, frames } = setup()
    const created = await runtime.invoke<{ note: Note }>(
      'notes.create',
      { title: 'x' },
      { principal },
    )
    const id = created.output.note.id
    frames.length = 0

    await expect(runtime.invoke('notes.markThenFail', { id }, { principal })).rejects.toThrow()

    // Nothing was published, which is right — the invocation failed.
    const projected = frames.filter(([, frame]) => frame.t === 'resource.updated')
    expect(projected).toHaveLength(0)

    // And nothing was written either. Publishing on failure would be wrong;
    // writing on failure and staying silent is worse, because a read returns
    // one answer while every subscriber holds another, and only an unrelated
    // later mutation reconciles them.
    expect((await notes.get(id))?.status).toBe('pending')
  })
})

describe('thread turns', () => {
  it('runs overlapping sends in order rather than interleaving them', async () => {
    const { runtime } = setup()
    const threads = createThreadRuntime(runtime)
    const created = await runtime.invoke<{ note: Note }>(
      'notes.create',
      { title: 'x' },
      { principal },
    )
    const id = created.output.note.id

    const send = (text: string) =>
      threads.send({
        threadId: 'thread_busy',
        principal,
        message: {
          parts: [
            { type: 'text', text },
            { type: 'command', action: 'notes.run', input: { id } },
          ],
        },
      })

    // Both sent before either finishes — a fast typist, or a client that does
    // not wait for a reply before sending the next line.
    await Promise.all([send('first'), send('second')])

    const events = await runtime.threadStore.readFrom('thread_busy')
    const order = events.flatMap(({ event }) =>
      event.type === 'message.part' && event.part.name === 'text'
        ? [(event.part.data as { text: string }).text]
        : [],
    )

    // A thread is a conversation, so its turns are answered in order.
    expect(order).toEqual(['first', 'second'])

    const roles = events.flatMap(({ event }) =>
      event.type === 'message.started' ? [event.role] : [],
    )

    // Both messages are recorded when they were said, so a second line typed
    // before the first is answered appears immediately rather than twenty
    // seconds later. Somebody who typed twice did say two things in a row;
    // holding the second back to make the transcript alternate meant a thread
    // that showed nothing at all while it waited.
    expect(roles).toEqual(['user', 'user', 'assistant', 'assistant'])
  })

  it('answers the first message without having read the second', async () => {
    const { runtime } = setup()
    const threads = createThreadRuntime(runtime)
    historySeen.length = 0

    // Both typed before either is answered, so both are recorded immediately.
    await Promise.all([
      threads.send({
        threadId: 'thread_context',
        principal,
        message: { parts: [{ type: 'text', text: 'first question' }] },
      }),
      threads.send({
        threadId: 'thread_context',
        principal,
        message: { parts: [{ type: 'text', text: 'second question' }] },
      }),
    ])

    expect(historySeen.map((turn) => turn.question)).toEqual(['first question', 'second question'])

    // The first turn's history stops at the question it answers. Recording the
    // second message the moment it arrived must not mean answering the first as
    // though the second had already been read.
    expect(historySeen[0]?.history).toEqual([])

    // The second turn opened later, so everything before it is legitimately
    // its history — including the first exchange.
    expect(historySeen[1]?.history).toEqual(['first question', 'heard: first question'])
  })

  it('creates a new thread only once when its first messages arrive together', async () => {
    const base = createMemoryThreadStore()
    let releaseCreate!: () => void
    const creating = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    let creates = 0
    const store: ThreadStore = {
      ...base,
      async create(thread) {
        creates += 1
        await creating
        return base.create(thread)
      },
    }
    const { runtime } = setup({ threads: store })
    const threads = createThreadRuntime(runtime)

    const first = threads.send({
      threadId: 'thread_first_race',
      principal,
      message: { parts: [{ type: 'text', text: 'first' }] },
    })
    const second = threads.send({
      threadId: 'thread_first_race',
      principal,
      message: { parts: [{ type: 'text', text: 'second' }] },
    })

    await vi.waitFor(() => expect(creates).toBe(1))
    releaseCreate()
    await Promise.all([first, second])

    expect(creates).toBe(1)
    const events = await store.readFrom('thread_first_race')
    expect(events.filter(({ event }) => event.type === 'message.started')).toHaveLength(4)
  })
})

describe('stopping a thread', () => {
  /** A plugin whose one action waits until released, so a turn can be caught mid-flight. */
  function slowApp() {
    let release = () => {}
    const started: Array<() => void> = []
    const holding = new Promise<void>((resolve) => {
      release = resolve
    })

    const plugin = definePlugin({
      id: 'slow',
      actions: {
        work: defineAction({
          input: z.object({ label: z.string() }),
          output: z.object({ label: z.string() }),
          execute: async (input, ctx) => {
            started.forEach((note) => note())
            await new Promise<void>((resolve, reject) => {
              void holding.then(resolve)
              ctx.signal.addEventListener('abort', () => reject(new Error('aborted')))
            })
            return { label: input.label }
          },
        }),
      },
    })

    return { app: defineApp({ plugins: [plugin] }), release: () => release(), started }
  }

  it('cancels the turn that is actually running', async () => {
    const { app, release } = slowApp()
    const runtime = createRuntime({
      app,
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })
    const threads = createThreadRuntime(runtime)

    const send = (label: string) =>
      threads.send({
        threadId: 'thread_stop',
        principal,
        message: { parts: [{ type: 'command', action: 'slow.work', input: { label } }] },
      })

    const first = send('a')
    const second = send('b')
    await new Promise((resolve) => setTimeout(resolve, 10))

    // Keyed by thread alone, the finishing turn would clear whichever turn was
    // running by then, and this would report nothing to stop.
    await expect(threads.stop({ threadId: 'thread_stop', principal })).resolves.toBe(true)

    release()
    await first
    // Queued behind a stop, so it never ran — otherwise "stop" would visibly
    // start the next thing.
    await expect(second).rejects.toThrow(/Stopped before this turn started/)
  })

  it('does not hold up a different thread', async () => {
    const { app, release } = slowApp()
    const runtime = createRuntime({
      app,
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })
    const threads = createThreadRuntime(runtime)

    const busy = threads.send({
      threadId: 'thread_busy',
      principal,
      message: { parts: [{ type: 'command', action: 'slow.work', input: { label: 'a' } }] },
    })

    // The queue is per thread. A global one would let one slow conversation
    // stall every other.
    const other = threads.send({
      threadId: 'thread_other',
      principal,
      message: { parts: [{ type: 'text', text: 'hello' }] },
    })

    await expect(other).resolves.toBeDefined()
    release()
    await busy
  })

  it('refuses a send once too many are already waiting', async () => {
    const { app, release } = slowApp()
    const runtime = createRuntime({
      app,
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })
    const threads = createThreadRuntime(runtime, { maxQueuedTurns: 2 })

    const send = () =>
      threads.send({
        threadId: 'thread_full',
        principal,
        message: { parts: [{ type: 'command', action: 'slow.work', input: { label: 'x' } }] },
      })

    const running = send()
    const queued = [send(), send()]

    // Accepting without bound turns a fast sender into unbounded memory.
    await expect(send()).rejects.toThrow(/Too many turns waiting/)

    release()
    await Promise.allSettled([running, ...queued])
  })
})

describe('repair after a failed mutation', () => {
  it('tells every open client to re-read what it touched', async () => {
    const { runtime, frames } = setup()
    const created = await runtime.invoke<{ note: Note }>(
      'notes.create',
      { title: 'x' },
      { principal },
    )
    const id = created.output.note.id
    frames.length = 0

    await expect(runtime.invoke('notes.markThenFail', { id }, { principal })).rejects.toThrow()

    // Published to the resource's topic, so a window that never made the
    // request repairs itself too — the rollback fixed the server, not them.
    const invalidations = frames.filter(([, frame]) => frame.t === 'resource.invalidated')
    expect(invalidations).toHaveLength(1)
    expect(invalidations[0]?.[0]).toBe(`resource/note/${id}`)

    // Never a delete: the row is alive, and asserting otherwise would make
    // every later update look like a resurrection and be refused.
    expect(frames.some(([, frame]) => frame.t === 'resource.deleted')).toBe(false)
  })

  it('hands the caller the same refs, for one that is watching nothing', async () => {
    const { runtime } = setup()
    const created = await runtime.invoke<{ note: Note }>(
      'notes.create',
      { title: 'x' },
      { principal },
    )
    const id = created.output.note.id

    await expect(runtime.invoke('notes.markThenFail', { id }, { principal })).rejects.toMatchObject(
      {
        invalidate: { resources: [{ type: 'note', id }] },
      },
    )
  })

  it('says nothing after a failed read, because a read changed nothing', async () => {
    const { runtime, frames } = setup()
    frames.length = 0

    await expect(runtime.invoke('notes.peek', { id: 'note_1' }, { principal })).rejects.toThrow()
    expect(frames.filter(([, frame]) => frame.t === 'resource.invalidated')).toHaveLength(0)
  })
})

describe('joining a live topic', () => {
  it('never delivers a live event before the replay it comes after', async () => {
    // A store that stalls its first read, so a live event can land in the
    // window between subscribing and finishing the replay — the window a real
    // reconnect sits in for as long as the read takes.
    const inner = createMemoryThreadStore()
    let release = () => {}
    const stalled = new Promise<void>((resolve) => {
      release = resolve
    })
    let firstRead = true

    const threads: ThreadStore = {
      create: inner.create.bind(inner),
      get: inner.get.bind(inner),
      append: inner.append.bind(inner),
      describeResume: inner.describeResume.bind(inner),
      cancellationVersion: inner.cancellationVersion.bind(inner),
      requestCancellation: inner.requestCancellation.bind(inner),
      acquireTurn: inner.acquireTurn.bind(inner),
      renewTurn: inner.renewTurn.bind(inner),
      releaseTurn: inner.releaseTurn.bind(inner),
      async readFrom(threadId, after) {
        if (firstRead) {
          firstRead = false
          await stalled
        }
        return inner.readFrom(threadId, after)
      },
    }

    const runtime = createRuntime({
      app: buildApp(),
      backplane: createMemoryBackplane(),
      threads,
      log: silentSink,
    })

    await runtime.emitThreadEvent('t1', {
      type: 'message.started',
      messageId: 'm1',
      role: 'assistant',
    })
    await runtime.emitThreadEvent('t1', {
      type: 'message.part',
      messageId: 'm1',
      part: { id: 'p1', name: 'text', data: { text: 'a' } },
    })

    const sent: ServerFrame[] = []
    const session = createSession({
      runtime,
      threads: createThreadRuntime(runtime),
      principal,
      send: (frame) => sent.push(frame),
    })

    const joining = session.handle({ t: 'topic.join', topic: 'thread/t1' })
    await runtime.emitThreadEvent('t1', { type: 'message.completed', messageId: 'm1' })
    release()
    await joining

    const cursors = sent.flatMap((frame) =>
      frame.t === 'thread.event' && frame.cursor ? [frame.cursor] : [],
    )

    // Ordering is the contract the client's cursor guard depends on. Out of
    // order is not merely untidy: the guard refuses anything at or below the
    // cursor it has, so a live event arriving early makes the replay that
    // follows it silently disappear.
    expect(cursors).toEqual([...cursors].sort())
    expect(new Set(cursors).size).toBe(cursors.length)
  })
})

describe('join lifecycle', () => {
  function stallingRuntime() {
    let release = () => {}
    const stalled = new Promise<void>((resolve) => {
      release = resolve
    })
    const inner = createMemoryBackplane()
    let subscribes = 0

    const runtime = createRuntime({
      app: buildApp(),
      threads: createMemoryThreadStore(),
      log: silentSink,
      backplane: {
        publish: inner.publish.bind(inner),
        async subscribe(topic, handler) {
          subscribes += 1
          await stalled
          return inner.subscribe(topic, handler)
        },
      },
    })

    return { runtime, release: () => release(), subscribes: () => subscribes }
  }

  it('subscribes once when two joins for a topic arrive together', async () => {
    const { runtime, release, subscribes } = stallingRuntime()
    const session = createSession({
      runtime,
      threads: createThreadRuntime(runtime),
      principal,
      send: () => {},
    })

    // Both frames pass the "already subscribed?" check before either subscribe
    // resolves, which is the whole difficulty: the check and the effect are
    // separated by an await.
    const first = session.handle({ t: 'topic.join', topic: 'thread/t1' })
    const second = session.handle({ t: 'topic.join', topic: 'thread/t1' })
    release()
    await Promise.all([first, second])

    expect(subscribes()).toBe(1)
  })

  it('does not keep a subscription for a session that closed mid-join', async () => {
    const { runtime, release } = stallingRuntime()
    const sent: ServerFrame[] = []
    const session = createSession({
      runtime,
      threads: createThreadRuntime(runtime),
      principal,
      send: (frame) => sent.push(frame),
    })

    const joining = session.handle({ t: 'topic.join', topic: 'thread/t1' })
    session.close()
    release()
    await joining

    // A subscription owned by a closed session delivers to a socket nobody is
    // reading, forever.
    expect(sent).toEqual([])
  })
})

describe('jobs', () => {
  it('runs a scheduled action as the principal who scheduled it', async () => {
    const queued: Array<{ job: Job; jobId: string }> = []
    const { runtime } = setup({
      runners: {
        background: {
          async enqueue(job, options) {
            const jobId = options.key ?? `job_${queued.length + 1}`
            queued.push({ job, jobId })
            return jobId
          },
        },
      },
      defaultRunner: 'background',
    })

    const created = await runtime.invoke<{ note: Note }>(
      'notes.create',
      { title: 'x' },
      { principal: { orgId: 'acme', userId: 'u1' } },
    )

    await runtime.schedule(
      'notes.run',
      { id: created.output.note.id },
      { delayMs: 60_000 },
      { principal: { orgId: 'acme', userId: 'u1' } },
    )

    expect(queued).toHaveLength(1)
    // A job that ran as "the system" would quietly escalate — every rule an
    // action relies on is written against a principal.
    expect(queued[0]?.job.principal).toEqual({ orgId: 'acme', userId: 'u1' })

    // The worker contract is just invoke, so the job meets the same rules.
    const result = await runtime.runJob(queued[0]!.job, { jobId: queued[0]!.jobId })
    expect(result.changes.length).toBeGreaterThan(0)
  })

  it('gives a job that narrates its own turn in the thread', async () => {
    const queued: Array<{ job: Job; jobId: string }> = []
    const { runtime } = setup({
      runners: {
        background: {
          async enqueue(job, options) {
            const jobId = options.key ?? 'job_1'
            queued.push({ job, jobId })
            return jobId
          },
        },
      },
      defaultRunner: 'background',
    })

    const created = await runtime.invoke<{ note: Note }>(
      'notes.create',
      { title: 'x' },
      { principal },
    )

    await runtime.schedule(
      'notes.run',
      { id: created.output.note.id },
      { threadId: 'thread_subject' },
      { principal },
    )

    await runtime.runJob(queued[0]!.job, { jobId: queued[0]!.jobId })

    const events = await runtime.threadStore.readFrom('thread_subject')
    const types = events.map(({ event }) =>
      event.type === 'message.part' ? `part:${event.part.name}` : event.type,
    )

    // Without the message the action runs with the null writer and every part
    // it writes is discarded — the work happens and leaves no account of
    // itself, which reads exactly like a job that never ran.
    expect(types[0]).toBe('message.started')
    expect(types).toContain('part:notes.progress')
    expect(types.at(-1)).toBe('message.completed')
  })

  it('rejects an unschedulable input at the call site, not in the worker', async () => {
    const { runtime } = setup({
      runners: {
        background: {
          async enqueue() {
            return 'job_1'
          },
        },
      },
      defaultRunner: 'background',
    })

    await expect(runtime.schedule('notes.run', { id: 42 }, {}, { principal })).rejects.toThrow()
  })

  it('refuses to schedule when no runner is configured', async () => {
    const { runtime } = setup()

    await expect(runtime.schedule('notes.run', { id: 'n1' }, {}, { principal })).rejects.toThrow(
      /no runner/,
    )
  })
})

describe('Action-object nested invocation', () => {
  it('resolves the registered Action and returns its validated output', async () => {
    const nestedPlugin = definePlugin({
      id: 'nested',
      actions: (action) => {
        const child = action({
          input: z.object({ value: z.number() }),
          output: z.object({ doubled: z.number() }),
          execute: ({ value }) => ({ doubled: value * 2 }),
        })

        const parent = action({
          input: z.object({ value: z.number() }),
          output: z.object({ answer: z.number() }),
          execute: async (input, ctx) => {
            const childOutput = await ctx.invoke(child, input)
            return { answer: childOutput.doubled }
          },
        })

        return { child, parent }
      },
    })
    const runtime = createRuntime({
      app: defineApp({ plugins: [nestedPlugin] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
    })

    await expect(
      runtime.invoke('nested.parent', { value: 21 }, { principal }),
    ).resolves.toMatchObject({ output: { answer: 42 } })
  })

  it('rejects an Action object that has not been registered', async () => {
    const orphan = defineAction({
      output: z.literal('never'),
      execute: () => 'never' as const,
    })
    const plugin = definePlugin({
      id: 'nested',
      actions: (action) => ({
        parent: action({
          execute: (_input, ctx) => ctx.invoke(orphan, undefined),
        }),
      }),
    })
    const runtime = createRuntime({
      app: defineApp({ plugins: [plugin] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
    })

    await expect(runtime.invoke('nested.parent', undefined, { principal })).rejects.toThrow(
      /before it has been registered/,
    )
  })

  it('rejects an Action object from a different app even when its id matches', async () => {
    const foreign = definePlugin({
      id: 'shared',
      actions: (action) => ({
        child: action({ output: z.literal('foreign'), execute: () => 'foreign' as const }),
      }),
    })
    const local = definePlugin({
      id: 'shared',
      actions: (action) => ({
        child: action({ output: z.literal('local'), execute: () => 'local' as const }),
        parent: action({
          output: z.literal('unreachable'),
          execute: (_input, ctx) => ctx.invoke(foreign.actions.child, undefined),
        }),
      }),
    })
    const runtime = createRuntime({
      app: defineApp({ plugins: [local] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
    })

    await expect(runtime.invoke('shared.parent', undefined, { principal })).rejects.toThrow(
      /not the Action instance registered/,
    )
  })
})

describe('resume', () => {
  it('decides what a client gets, and says which it is', () => {
    // First join: nothing to resume from.
    expect(selectResume({ cursorFound: true, hasEvents: true })).toEqual({ mode: 'full-replay' })

    // Nothing in the log at all.
    expect(selectResume({ cursorFound: true, hasEvents: false })).toEqual({ mode: 'none' })

    // A cursor the log still contains: send what came after it.
    expect(selectResume({ cursor: '5', cursorFound: true, hasEvents: true })).toEqual({
      mode: 'offset',
      after: '5',
    })

    // A cursor the log has lost. Honouring it would start the stream at a
    // position the server cannot locate, leaving the client believing it has a
    // whole thread when it has a fragment.
    expect(selectResume({ cursor: '5', cursorFound: false, hasEvents: true })).toEqual({
      mode: 'expired',
    })
  })

  it('tells a joining session which replay it received', async () => {
    const { runtime } = setup()
    const threads = createThreadRuntime(runtime)
    const created = await runtime.invoke<{ note: Note }>(
      'notes.create',
      { title: 'x' },
      { principal },
    )
    await threads.send({
      threadId: 'thread_resume',
      principal,
      message: {
        parts: [{ type: 'command', action: 'notes.run', input: { id: created.output.note.id } }],
      },
    })

    const joins: ServerFrame[] = []
    const session = createSession({
      runtime,
      threads,
      principal,
      send: (frame) => joins.push(frame),
    })

    // Cold join: everything, and told so.
    await session.handle({ t: 'topic.join', topic: 'thread/thread_resume' })
    const first = joins.find((frame) => frame.t === 'topic.ready')
    expect(first).toMatchObject({ resume: 'full-replay' })

    // Rejoining from a cursor the log has never held.
    joins.length = 0
    const stale = createSession({ runtime, threads, principal, send: (frame) => joins.push(frame) })
    await stale.handle({ t: 'topic.join', topic: 'thread/thread_resume', cursor: '999999999999' })
    expect(joins.find((frame) => frame.t === 'topic.ready')).toMatchObject({ resume: 'expired' })
  })
})

describe('commit-safe delivery', () => {
  it('completes the invocation even when delivery fails, and redelivers later', async () => {
    const delivered: ServerFrame[] = []
    let broken = true

    const runtime = createRuntime({
      app: buildApp(),
      threads: createMemoryThreadStore(),
      backplane: {
        publish: async (_topic, message) => {
          if (broken) throw new Error('backplane down')
          if (isClientBound(message)) delivered.push(message)
        },
        subscribe: createMemoryBackplane().subscribe,
      },
      // The failure is the subject of this test, not a surprise.
      log: silentSink,
    })

    // The write commits and the caller succeeds, even though nobody can be told.
    const created = await runtime.invoke<{ note: Note }>(
      'notes.create',
      { title: 'x' },
      { principal },
    )
    expect(created.output.note.id).toBe('note_1')
    await runtime.drainProjections()
    expect(delivered).toHaveLength(0)

    // The intent was durable, so recovery is delivery — never re-execution.
    broken = false
    const count = await runtime.drainProjections()
    expect(count).toBe(3)
    expect(delivered.map((frame) => frame.t)).toEqual([
      'resource.updated',
      'collection.invalidated',
      'type.changed',
    ])

    // And nothing is delivered twice.
    expect(await runtime.drainProjections()).toBe(0)
  })
})

describe('idempotency', () => {
  const withKeys = () =>
    createRuntime({
      app: buildApp(),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      idempotency: createMemoryIdempotencyStore(),
      log: silentSink,
    })

  const executionRuntime = (
    execute: (execution: ExecutionMeta) => unknown | Promise<unknown>,
    options: Partial<RuntimeOptions> = {},
  ) => {
    const plugin = definePlugin({
      id: 'execution',
      actions: (action) => ({
        inspect: action({ execute: (_input, ctx) => execute(ctx.execution) }),
        other: action({ execute: (_input, ctx) => execute(ctx.execution) }),
      }),
    })
    return createRuntime({
      app: defineApp({ plugins: [plugin] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
      ...options,
    })
  }

  it('exposes one opaque idempotency key across attempts and a new attempt id per claim', async () => {
    const seen: ExecutionMeta[] = []
    const runtime = executionRuntime(
      (execution) => {
        seen.push(execution)
        throw new Error('retry me')
      },
      { idempotency: createMemoryIdempotencyStore() },
    )
    const options = { principal, requestKey: 'charge-order-42' }

    await expect(runtime.invoke('execution.inspect', undefined, options)).rejects.toMatchObject({
      code: 'action_failed',
      cause: new Error('retry me'),
    })
    await expect(runtime.invoke('execution.inspect', undefined, options)).rejects.toMatchObject({
      code: 'action_failed',
      cause: new Error('retry me'),
    })

    expect(seen).toHaveLength(2)
    expect(seen[0]?.idempotencyKey).toMatch(/^praxem_[a-f0-9]{64}$/)
    expect(seen[1]?.idempotencyKey).toBe(seen[0]?.idempotencyKey)
    expect(seen[0]?.attemptId).toEqual(expect.any(String))
    expect(seen[1]?.attemptId).not.toBe(seen[0]?.attemptId)
  })

  it('scopes external idempotency keys by principal and action', async () => {
    const runtime = executionRuntime((execution) => execution)
    const requestKey = 'same-caller-key'

    const first = await runtime.invoke<ExecutionMeta>('execution.inspect', undefined, {
      principal,
      requestKey,
    })
    const otherAction = await runtime.invoke<ExecutionMeta>('execution.other', undefined, {
      principal,
      requestKey,
    })
    const otherOrg = await runtime.invoke<ExecutionMeta>('execution.inspect', undefined, {
      principal: { orgId: 'other' },
      requestKey,
    })

    expect(
      new Set([
        first.output.idempotencyKey,
        otherAction.output.idempotencyKey,
        otherOrg.output.idempotencyKey,
      ]).size,
    ).toBe(3)
    expect(first.output.attemptId).toBeUndefined()
  })

  it('only exposes an idempotency key when the caller names the intent', async () => {
    const runtime = executionRuntime((execution) => execution)

    const unnamed = await runtime.invoke<ExecutionMeta>('execution.inspect', undefined, {
      principal,
    })
    const named = await runtime.invoke<ExecutionMeta>('execution.inspect', undefined, {
      principal,
      requestKey: 'external-only',
    })

    expect(unnamed.output).toEqual({})
    expect(named.output.idempotencyKey).toMatch(/^praxem_[a-f0-9]{64}$/)
    // No Praxem store means no lease claim, but an external provider can still
    // deduplicate the stable intent the caller supplied.
    expect(named.output.attemptId).toBeUndefined()
  })

  it('gives the store factory the same execution identity as the action', async () => {
    let storeExecution: ExecutionMeta | undefined
    const plugin = definePlugin({
      id: 'stored-execution',
      store:
        () =>
        ({ execution }) => {
          storeExecution = execution
          return {}
        },
      actions: (action) => ({
        inspect: action({ execute: (_input, ctx) => ctx.execution }),
      }),
    })
    const runtime = createRuntime({
      app: defineApp({ plugins: [plugin] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      idempotency: createMemoryIdempotencyStore(),
      log: silentSink,
    })

    const result = await runtime.invoke<ExecutionMeta>('stored-execution.inspect', undefined, {
      principal,
      requestKey: 'database-effect',
    })

    expect(storeExecution).toEqual(result.output)
    expect(storeExecution?.idempotencyKey).toMatch(/^praxem_[a-f0-9]{64}$/)
    expect(storeExecution?.attemptId).toEqual(expect.any(String))
  })

  it('runs once for a repeated request key and returns the first result', async () => {
    const runtime = withKeys()
    const options = { principal, requestKey: 'create:launch-checklist' }

    const first = await runtime.invoke<{ note: Note }>('notes.create', { title: 'x' }, options)
    const second = await runtime.invoke<{ note: Note }>('notes.create', { title: 'x' }, options)

    expect(second.output.note.id).toBe(first.output.note.id)
    // One record, not two: the retry did not write again.
    const all = await runtime.list('note', {}, { principal })
    expect(all.items).toHaveLength(1)
  })

  it('scopes keys by action, so two calls sharing one key do not answer for each other', async () => {
    const runtime = withKeys()
    const key = 'gesture-1'

    const created = await runtime.invoke<{ note: Note }>(
      'notes.create',
      { title: 'x' },
      { principal, requestKey: key },
    )

    // A client generating one key per user gesture reuses it across whatever
    // that gesture calls. Keyed by request alone, this would return the create's
    // stored result instead of running.
    await runtime.invoke(
      'notes.run',
      { id: created.output.note.id },
      { principal, requestKey: key },
    )

    expect((await notes.get(created.output.note.id))?.status).toBe('done')
  })

  it('refuses the same key with different arguments rather than guessing', async () => {
    const runtime = withKeys()
    const key = 'create:one'

    await runtime.invoke('notes.create', { title: 'first' }, { principal, requestKey: key })

    // Returning the stored result would be wrong, and running would be worse —
    // the caller believes they are deduplicating while two different things
    // happen. Only refusing cannot silently do the wrong one.
    await expect(
      runtime.invoke('notes.create', { title: 'second' }, { principal, requestKey: key }),
    ).rejects.toThrow(/already used for a different/)
  })

  it('says which of the two conflicts a retry could resolve', async () => {
    const runtime = withKeys()

    // Both refusals are `conflict`, and a caller with a retry budget has to do
    // opposite things with them. Asserted together because the pair is the
    // point: either one alone would pass with the classification inverted.
    await runtime.invoke('notes.create', { title: 'first' }, { principal, requestKey: 'reused' })
    const reused = await runtime
      .invoke('notes.create', { title: 'second' }, { principal, requestKey: 'reused' })
      .catch((error: unknown) => error)

    const { runtime: held, started, release } = holding()
    const first = held.invoke('held.run', undefined, { principal, requestKey: 'held' })
    await started
    const contended = await held
      .invoke('held.run', undefined, { principal, requestKey: 'held' })
      .catch((error: unknown) => error)
    release()
    await first

    expect(reused).toBeInstanceOf(RuntimeError)
    expect((reused as RuntimeError).code).toBe('conflict')
    // The arguments are what the key disagrees with, and a redelivery brings the
    // same ones back. No number of attempts changes the answer.
    expect((reused as RuntimeError).retryable).toBe(false)
    expect(isTerminal(reused)).toBe(true)

    expect(contended).toBeInstanceOf(RuntimeError)
    expect((contended as RuntimeError).code).toBe('conflict')
    // Nothing is wrong with the request; a live attempt holds it, under a lease
    // that expires. Giving up here strands work the runtime already accepted.
    expect((contended as RuntimeError).retryable).toBe(true)
    expect(isTerminal(contended)).toBe(false)
    // And when it will be free, which is what lets a caller defer rather than
    // spend an attempt discovering it. The lease is the bound.
    expect(retryAfterOf(contended)).toBe(DEFAULT_INVOCATION_LEASE_MS)
    // The terminal one has no expiry, because it has no moment that would help.
    expect(retryAfterOf(reused)).toBeUndefined()
  })

  it('bounds the wait by the lease the application configured', async () => {
    const { runtime, started, release } = holding({ invocationLeaseMs: 250 })

    const first = runtime.invoke('held.run', undefined, { principal, requestKey: 'k' })
    await started
    const refused = await runtime
      .invoke('held.run', undefined, { principal, requestKey: 'k' })
      .catch((error: unknown) => error)
    release()
    await first

    // A shorter lease is a shorter refusal, so the advice has to come from the
    // configured value rather than the default — an app that tuned one and was
    // told to wait the other would defer for six times too long.
    expect(retryAfterOf(refused)).toBe(250)
  })

  it("leaves a failure it cannot classify to the caller's own policy", async () => {
    const runtime = setup({}).runtime

    const failed = await runtime
      .invoke('notes.boom', { id: 'anything' }, { principal })
      .catch((error: unknown) => error)

    // A domain error may well succeed on a second attempt, and may equally be a
    // deterministic bug. `undefined` is the runtime saying so rather than
    // picking — and `isTerminal` must not read it as a reason to stop, or every
    // transient failure a driver used to survive becomes a dead letter.
    expect((failed as RuntimeError).code).toBe('action_failed')
    expect((failed as RuntimeError).retryable).toBeUndefined()
    expect(isTerminal(failed)).toBe(false)
  })

  it('recognises the same request written in a different key order', async () => {
    const runtime = withKeys()
    const key = 'create:stable'

    const first = await runtime.invoke<{ note: Note }>(
      'notes.create',
      { title: 'x', extra: 1 },
      { principal, requestKey: key },
    )
    // A retry serialised by a different client should not look like a new
    // intent just because its JSON came out in another order.
    const second = await runtime.invoke<{ note: Note }>(
      'notes.create',
      { extra: 1, title: 'x' },
      { principal, requestKey: key },
    )

    expect(second.output.note.id).toBe(first.output.note.id)
  })

  it('lets a later attempt take over a key whose holder went quiet', async () => {
    let clock = 0
    const runtime = setup({
      idempotency: createMemoryIdempotencyStore({ now: () => clock }),
      invocationLeaseMs: 1000,
    }).runtime

    const store = createMemoryIdempotencyStore({ now: () => clock })
    const first = await store.begin('k', { fingerprint: 'f', leaseMs: 1000 })
    expect(first.status).toBe('fresh')

    // Still working, so nobody else may start.
    clock = 500
    expect((await store.begin('k', { fingerprint: 'f', leaseMs: 1000 })).status).toBe('in_flight')

    // Gone quiet past its lease: presumed dead, because a claim with no expiry
    // blocks the intent forever the first time a process dies mid-invocation.
    clock = 2000
    const takeover = await store.begin('k', { fingerprint: 'f', leaseMs: 1000 })
    expect(takeover.status).toBe('fresh')

    // And the presumed-dead attempt must not finish over the new one.
    if (first.status !== 'fresh' || takeover.status !== 'fresh') throw new Error('unreachable')
    expect(await store.complete('k', { token: first.token, result: 'zombie' })).toBe(false)
    // Still in flight — not `done` with the zombie's answer. The takeover is
    // working and its lease is live; publishing an outcome it never produced
    // would be worse than either of them being slow.
    expect((await store.begin('k', { fingerprint: 'f', leaseMs: 1000 })).status).toBe('in_flight')

    expect(await store.complete('k', { token: takeover.token, result: 'real' })).toBe(true)
    expect(await store.begin('k', { fingerprint: 'f', leaseMs: 1000 })).toEqual({
      status: 'done',
      result: 'real',
    })

    void runtime
  })

  it('renews a live claim without letting an expired holder revive it', async () => {
    let clock = 0
    const store = createMemoryIdempotencyStore({ now: () => clock })
    const claim = await store.begin('renewed', { fingerprint: 'f', leaseMs: 1000 })
    if (claim.status !== 'fresh') throw new Error('expected a fresh claim')

    clock = 750
    expect(await store.renew('renewed', claim.token, 1000)).toBe(true)
    clock = 1200
    expect((await store.begin('renewed', { fingerprint: 'f', leaseMs: 1000 })).status).toBe(
      'in_flight',
    )

    // Once the extended lease itself lapses, this token is no longer proof of
    // ownership even if nobody has claimed the key yet.
    clock = 2000
    expect(await store.renew('renewed', claim.token, 1000)).toBe(false)
    expect(await store.complete('renewed', { token: claim.token, result: 'late' })).toBe(false)
  })

  it('keeps a slow healthy invocation claimed until it completes', async () => {
    // Long enough that a busy event loop under parallel test load cannot stall
    // past a renewal (every lease / 3) — the 30ms this used to use expired on a
    // 20ms stall, which tested the machine rather than the renewal.
    const leaseMs = 300
    let runs = 0
    let finish = () => {}
    const finished = new Promise<void>((resolve) => (finish = resolve))
    const slow = definePlugin({
      id: 'slow',
      actions: (action) => ({
        run: action({
          execute: async () => {
            runs += 1
            // Held open by the test rather than for a fixed time, so the
            // assertion below always lands while this is still running. Only
            // the first: a second run means the claim was taken over, and it
            // should fail the assertion at once rather than hang.
            if (runs === 1) await finished
            return { runs }
          },
        }),
      }),
    })
    const runtime = createRuntime({
      app: defineApp({ plugins: [slow] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      idempotency: createMemoryIdempotencyStore(),
      invocationLeaseMs: leaseMs,
      log: silentSink,
    })
    const options = { principal, requestKey: 'slow-but-alive' }

    const first = runtime.invoke('slow.run', undefined, options)
    // Two whole leases: the claim is still held only if it was renewed.
    await new Promise((resolve) => setTimeout(resolve, leaseMs * 2))
    await expect(runtime.invoke('slow.run', undefined, options)).rejects.toThrow(/in flight/)
    finish()
    const completed = await first
    const replayed = await runtime.invoke('slow.run', undefined, options)

    expect(runs).toBe(1)
    expect(replayed).toEqual(completed)
  })

  it('rejects an outcome when the store refuses its completion fence', async () => {
    const inner = createMemoryIdempotencyStore()
    const refusing: IdempotencyStore = {
      ...inner,
      complete: async () => false,
    }
    const outbox = createMemoryOutbox()
    const { runtime } = setup({ idempotency: refusing, outbox })

    await expect(
      runtime.invoke('notes.create', { title: 'stale' }, { principal, requestKey: 'stale' }),
    ).rejects.toThrow(/superseded/)

    // Completion is checked before projection intent. The stale attempt cannot
    // leak through the retry worker later, and the transaction rolled its store
    // write back.
    expect(await outbox.pending()).toEqual([])
    expect(notes.size).toBe(0)
  })

  it('aborts cooperative work when renewal says the attempt lost ownership', async () => {
    const inner = createMemoryIdempotencyStore()
    let completions = 0
    const superseding: IdempotencyStore = {
      ...inner,
      renew: async () => false,
      complete: async (...args) => {
        completions += 1
        return inner.complete(...args)
      },
    }
    const waiting = definePlugin({
      id: 'waiting',
      actions: (action) => ({
        run: action({
          execute: async (_input, ctx) =>
            new Promise((_resolve, reject) => {
              ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true })
            }),
        }),
      }),
    })
    const runtime = createRuntime({
      app: defineApp({ plugins: [waiting] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      idempotency: superseding,
      invocationLeaseMs: 30,
      log: silentSink,
    })

    await expect(
      runtime.invoke('waiting.run', undefined, { principal, requestKey: 'taken-over' }),
    ).rejects.toThrow(/superseded/)
    expect(completions).toBe(0)
  })

  it('scopes keys by org, so two tenants cannot collide', async () => {
    const runtime = withKeys()
    const key = 'create:same-name'

    await runtime.invoke('notes.create', { title: 'x' }, { principal, requestKey: key })
    await runtime.invoke(
      'notes.create',
      { title: 'y' },
      { principal: { orgId: 'other' }, requestKey: key },
    )

    const all = await runtime.list('note', {}, { principal })
    expect(all.items).toHaveLength(2)
  })

  it('rejects a second attempt while the first is still running', async () => {
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    let began!: () => void
    const started = new Promise<void>((resolve) => {
      began = resolve
    })
    const runtime = executionRuntime(
      async () => {
        began()
        await blocked
      },
      { idempotency: createMemoryIdempotencyStore() },
    )
    const options = { principal, requestKey: 'slow' }

    const inFlight = runtime.invoke('execution.inspect', undefined, options)
    await started
    await expect(runtime.invoke('execution.inspect', undefined, options)).rejects.toThrow(
      /already in flight/,
    )
    release()
    await inFlight
  })

  it('releases the key when an attempt fails, so a retry can proceed', async () => {
    const runtime = withKeys()
    const options = { principal, requestKey: 'retry-me' }

    await expect(runtime.invoke('notes.boom', { id: 'x' }, options)).rejects.toMatchObject({
      code: 'action_failed',
      cause: new Error('nope'),
    })
    // Not poisoned: the caller is expected to retry a failure.
    await expect(runtime.invoke('notes.boom', { id: 'x' }, options)).rejects.toMatchObject({
      code: 'action_failed',
      cause: new Error('nope'),
    })
  })
})

describe('threads', () => {
  it('records a user message, then narrates the work into an assistant message', async () => {
    const { runtime } = setup()
    const threads = createThreadRuntime(runtime)
    const created = await runtime.invoke<{ note: Note }>(
      'notes.create',
      { title: 'x' },
      { principal },
    )

    await threads.send({
      threadId: 'thread_1',
      principal,
      message: {
        parts: [
          { type: 'resource', resource: { type: 'note', id: created.output.note.id } },
          { type: 'command', action: 'notes.run', input: { id: created.output.note.id } },
        ],
      },
    })

    const events = await runtime.threadStore.readFrom('thread_1')
    const names = events.map(({ event }) =>
      event.type === 'message.part' ? event.part.name : event.type,
    )

    expect(names).toEqual([
      'message.started',
      'resource',
      'command',
      'message.completed',
      'message.started',
      'action',
      'notes.progress',
      'notes.progress',
      'action',
      'message.completed',
    ])
  })

  it('rejects a part payload that does not match its schema', async () => {
    const { runtime } = setup()
    const writer = runtime.threadWriter('thread_2', 'msg_1')
    await expect(
      writer.write({ type: 'notes.progress', data: { step: 'not a number' } }),
    ).rejects.toThrow(/Invalid payload for part "notes.progress"/)
  })

  it('streams text as appends rather than re-sending the accumulation', async () => {
    const { runtime } = setup()
    const writer = runtime.threadWriter('thread_3', 'msg_1')
    const id = writer.partId()
    await writer.text('Hel', { id })
    await writer.text('lo', { id })

    const events = await runtime.threadStore.readFrom('thread_3')
    const deltas = events.flatMap(({ event }) =>
      event.type === 'message.part.delta' ? [event.delta] : [],
    )

    // What travels is the addition, not the accumulation. Re-sending the whole
    // string per token costs 13 MB of durable log for a 27 KB answer.
    expect(deltas).toEqual(['Hel', 'lo'])
  })

  it('streams a transient part without writing it to the log', async () => {
    const status = definePart({
      schema: z.object({ label: z.string() }),
      transient: true,
    })

    const app = defineApp({
      plugins: [definePlugin({ id: 'live', parts: { status } })],
    })
    const published: string[] = []
    const runtime = createRuntime({
      app,
      threads: createMemoryThreadStore(),
      log: silentSink,
      backplane: {
        publish: async (_topic, frame) => {
          if (frame.t === 'thread.event') published.push(frame.transient ? 'transient' : 'durable')
        },
        subscribe: createMemoryBackplane().subscribe,
      },
    })

    const writer = runtime.threadWriter('thread_4', 'msg_1')
    await writer.write(status({ label: 'Thinking…' }, { id: 'spinner' }))
    await writer.text('done', { id: 'answer' })

    // Both were streamed; only the durable one is in the log, so a thread
    // replayed as evidence contains the answer and not the spinner.
    expect(published).toEqual(['transient', 'durable'])
    const events = await runtime.threadStore.readFrom('thread_4')
    expect(events.map(({ event }) => event.type)).toEqual(['message.part.delta'])
  })
})

describe('context composition', () => {
  it('gives an action only the facilities it composed', async () => {
    const bare = defineAction({
      execute: (_input, ctx) => {
        // Base facilities are always present; nothing else is.
        expect(ctx.principal.orgId).toBe('test')
        expect(Object.keys(ctx).sort()).toEqual([
          'event',
          'execution',
          'invoke',
          'log',
          'principal',
          'schedule',
          'signal',
          'tools',
          'trace',
          'transcript',
          'tx',
          'unschedule',
        ])
        return true
      },
    })

    const app = defineApp({ plugins: [definePlugin({ id: 'bare', actions: { check: bare } })] })
    const runtime = createRuntime({
      app,
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })

    await expect(runtime.invoke('bare.check', undefined, { principal })).resolves.toMatchObject({
      output: true,
    })
  })

  it('writes to a no-op thread outside a thread, so the action stays reusable', async () => {
    const { runtime } = setup()
    const created = await runtime.invoke<{ note: Note }>(
      'notes.create',
      { title: 'x' },
      { principal },
    )

    // Same action the thread runtime invokes — called directly here.
    await expect(
      runtime.invoke('notes.run', { id: created.output.note.id }, { principal }),
    ).resolves.toMatchObject({ output: { status: 'done' } })
  })
})

describe('Thread definitions', () => {
  it('namespaces a definition id with the plugin that declared it', () => {
    const app = buildApp()
    expect(Object.keys(app.threads)).toEqual(['notes.conversation'])
    expect(app.threads['notes.conversation']?.id).toBe('notes.conversation')
  })

  it('records which plugin declared each definition', () => {
    const app = buildApp()
    expect(app.pluginOfThread['notes.conversation']?.id).toBe('notes')
  })

  it('builds definitions after actions, so they hold the registered instance', () => {
    const app = buildApp()
    // Not merely an action with the same shape: the same object, already named.
    expect(app.threads['notes.conversation']?.messages?.action).toBe(app.actions['notes.reply'])
    expect(app.threads['notes.conversation']?.messages?.action.id).toBe('notes.reply')
  })

  it('rejects two plugins sharing an id before their definitions can collide', () => {
    const conversation = (id: string) =>
      definePlugin({
        id,
        threads: (thread) => ({ conversation: thread({ access: allowAll }) }),
      })

    // A definition id is `${pluginId}.${key}`, so the only way two of them
    // collide is two plugins claiming the same id — which is refused first, and
    // names the actual mistake rather than the symptom it would have produced.
    expect(() => defineApp({ plugins: [conversation('chat'), conversation('chat')] })).toThrow(
      /Duplicate plugin id: chat/,
    )
    // And two distinct plugins keep their own namespace rather than colliding.
    expect(
      Object.keys(defineApp({ plugins: [conversation('chat'), conversation('support')] }).threads),
    ).toEqual(['chat.conversation', 'support.conversation'])
  })

  it('rejects a definition routing messages to an action from another app', () => {
    const other = definePlugin({
      id: 'notes',
      actions: (action) => ({
        reply: action({
          input: z.object({ text: z.string() }),
          execute: async () => ({ answered: true }),
        }),
      }),
    })

    // Same id as the fixture's handler, different object — which is exactly the
    // mistake that would otherwise route a message into nothing.
    const stranger = definePlugin({
      id: 'chat',
      threads: (thread) => ({
        conversation: thread({
          messages: { action: other.actions.reply },
          access: allowAll,
        }),
      }),
    })

    expect(() => defineApp({ plugins: [stranger] })).toThrow(
      /routes messages to an action that is not registered in this app/,
    )
  })

  it('carries the declared parts through as documentation', () => {
    const app = buildApp()
    expect(app.threads['notes.conversation']?.parts).toEqual([parts.progress])
  })
})

describe('Message routing', () => {
  it('answers an uncommanded message with the action its definition declares', async () => {
    const { runtime, frames } = setup()
    const threads = createThreadRuntime(runtime)

    await threads.send({
      threadId: 'thread_words',
      principal,
      message: { parts: [{ type: 'text', text: 'what is left?' }] },
    })

    const events = (await runtime.threadStore.readFrom('thread_words')).map(({ event }) => event)

    // The handler ran as an ordinary action — so the thread carries its
    // `action` part, running then completed, exactly as a command would.
    const actionParts = events
      .filter((event) => event.type === 'message.part')
      .map((event) => (event as Extract<typeof event, { type: 'message.part' }>).part)
      .filter((part) => part.name === 'action')
    expect(actionParts.map((part) => (part.data as { actionId: string }).actionId)).toContain(
      'notes.reply',
    )

    // And its answer reached the assistant message, appended as deltas.
    const said = events
      .filter((event) => event.type === 'message.part.delta')
      .map((event) => (event as Extract<typeof event, { type: 'message.part.delta' }>).delta)
      .join('')
    expect(said).toContain('heard: what is left?')
  })

  it('records the kind of work on the thread it creates', async () => {
    const { runtime } = setup()
    const threads = createThreadRuntime(runtime)

    await threads.send({
      threadId: 'thread_kind',
      principal,
      message: { parts: [{ type: 'text', text: 'hello' }] },
    })

    const thread = await runtime.threadStore.get('thread_kind')
    expect(thread?.definitionId).toBe('notes.conversation')
  })

  it('leaves a message as durable context when nothing declares an answer', async () => {
    const silent = definePlugin({
      id: 'silent',
      actions: (action) => ({
        noop: action({ effect: 'read', execute: async () => true }),
      }),
    })

    const runtime = createRuntime({
      app: defineApp({ plugins: [silent] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })
    const threads = createThreadRuntime(runtime)

    // Completes rather than failing: a thread with no declared answer is inert,
    // not broken.
    await expect(
      threads.send({
        threadId: 'thread_quiet',
        principal,
        message: { parts: [{ type: 'text', text: 'anyone there?' }] },
      }),
    ).resolves.toMatchObject({ threadId: 'thread_quiet' })

    // The user's own words are still durable. What is absent is any answer:
    // the assistant message opens and completes with nothing written into it.
    const events = (await runtime.threadStore.readFrom('thread_quiet')).map(({ event }) => event)
    const assistant = events.find(
      (event) => event.type === 'message.started' && event.role === 'assistant',
    ) as Extract<(typeof events)[number], { type: 'message.started' }> | undefined

    expect(assistant).toBeDefined()
    expect(
      events.some(
        (event) =>
          (event.type === 'message.part' || event.type === 'message.part.delta') &&
          event.messageId === assistant!.messageId,
      ),
    ).toBe(false)
    expect(
      events.some(
        (event) => event.type === 'message.completed' && event.messageId === assistant!.messageId,
      ),
    ).toBe(true)
  })

  it('refuses to guess when an app declares several kinds of thread', async () => {
    const kinds = definePlugin({
      id: 'many',
      threads: (thread) => ({
        first: thread({ access: allowAll }),
        second: thread({ access: allowAll }),
      }),
    })

    const runtime = createRuntime({
      app: defineApp({ plugins: [kinds] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })

    await expect(
      createThreadRuntime(runtime).send({
        threadId: 'thread_ambiguous',
        principal,
        message: { parts: [{ type: 'text', text: 'hi' }] },
      }),
    ).rejects.toThrow(/must name which kind of thread/)
  })

  it('rejects a send naming a definition the app does not declare', async () => {
    const { runtime } = setup()

    await expect(
      createThreadRuntime(runtime).send({
        threadId: 'thread_unknown',
        principal,
        definition: 'notes.imaginary',
        message: { parts: [{ type: 'text', text: 'hi' }] },
      }),
    ).rejects.toThrow(/No thread definition "notes.imaginary"/)
  })

  it('will not let a later send redefine what a thread is', async () => {
    const { runtime } = setup()
    const threads = createThreadRuntime(runtime)

    await threads.send({
      threadId: 'thread_fixed',
      principal,
      definition: 'notes.conversation',
      message: { parts: [{ type: 'text', text: 'first' }] },
    })
    await threads.send({
      threadId: 'thread_fixed',
      principal,
      definition: 'notes.imaginary',
      message: { parts: [{ type: 'text', text: 'second' }] },
    })

    const thread = await runtime.threadStore.get('thread_fixed')
    expect(thread?.definitionId).toBe('notes.conversation')
  })

  it('denies a send the definition refuses', async () => {
    const guarded = definePlugin({
      id: 'guarded',
      actions: (action) => ({
        reply: action({
          input: z.object({ text: z.string() }),
          execute: async () => ({ answered: true }),
        }),
      }),
      threads: (thread, plugin) => ({
        conversation: thread({
          messages: { action: plugin.actions.reply },
          access: { ...allowAll, participate: ({ principal }) => principal.userId === 'owner' },
        }),
      }),
    })

    const runtime = createRuntime({
      app: defineApp({ plugins: [guarded] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })

    await expect(
      createThreadRuntime(runtime).send({
        threadId: 'thread_guarded',
        principal: { orgId: 'org_1', userId: 'stranger' },
        message: { parts: [{ type: 'text', text: 'let me in' }] },
      }),
    ).rejects.toThrow(/Not allowed to start thread/)

    // And nothing was written. A refusal that still persists the thread lets
    // the refused caller reserve the id, bound to an org and a definition, so
    // the legitimate creator can never make the thread they meant.
    expect(await runtime.threadStore.get('thread_guarded')).toBeNull()
  })
})

describe('Scheduling by Action object', () => {
  it('schedules the registered Action and validates its input at the call site', async () => {
    const enqueued: Array<{ job: Job; options: unknown }> = []
    const records: LogRecord[] = []
    const scheduling = definePlugin({
      id: 'sched',
      actions: (action) => {
        const later = action({
          input: z.object({ id: z.string() }),
          execute: async (input, ctx) => {
            ctx.log.info('sched.later-ran', 'The scheduled Action ran.')
            return input.id
          },
        })

        const plan = action({
          input: z.object({ id: z.string() }),
          execute: (input, ctx) => ctx.schedule(later, { id: input.id }, { delayMs: 5 }),
        })

        return { later, plan }
      },
    })

    const runtime = createRuntime({
      app: defineApp({ plugins: [scheduling] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: (record) => records.push(record),
      runners: {
        background: {
          enqueue: async (job, options) => {
            enqueued.push({ job, options })
            return 'job_1'
          },
        },
      },
      defaultRunner: 'background',
    })

    await runtime.invoke('sched.plan', { id: 'n1' }, { principal })

    // The id still crosses the queue as a string — a job payload is data, and
    // an object reference does not survive the trip.
    expect(enqueued).toHaveLength(1)
    expect(enqueued[0]?.job).toMatchObject({ actionId: 'sched.later', input: { id: 'n1' } })
    expect(enqueued[0]?.job.trace).toMatchObject({
      traceId: expect.any(String),
      parentInvocationId: expect.any(String),
    })

    await runtime.runJob(enqueued[0]!.job, { jobId: 'job_1' })
    const ran = records.find((record) => record.event === 'sched.later-ran')
    expect(ran?.fields['traceId']).toBe(enqueued[0]?.job.trace?.traceId)
    expect(ran?.fields['parentInvocationId']).toBe(enqueued[0]?.job.trace?.parentInvocationId)
    expect(ran?.fields['invocationId']).not.toBe(ran?.fields['parentInvocationId'])
  })

  it('refuses an Action object from a different app even when its id matches', async () => {
    const stranger = definePlugin({
      id: 'sched',
      actions: (action) => ({
        later: action({
          input: z.object({ id: z.string() }),
          execute: async (input) => input.id,
        }),
      }),
    })

    const scheduling = definePlugin({
      id: 'sched',
      actions: (action) => ({
        later: action({
          input: z.object({ id: z.string() }),
          execute: async (input) => input.id,
        }),
        plan: action({
          input: z.object({ id: z.string() }),
          // Same id, different instance: resolving this by name would run the
          // wrong app's action and say nothing about it.
          execute: (input, ctx) => ctx.schedule(stranger.actions.later, { id: input.id }),
        }),
      }),
    })

    const runtime = createRuntime({
      app: defineApp({ plugins: [scheduling] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
      runners: { background: { enqueue: async () => 'job_1' } },
      defaultRunner: 'background',
    })

    await expect(runtime.invoke('sched.plan', { id: 'n1' }, { principal })).rejects.toThrow(
      /is not the Action instance registered in this Praxem app/,
    )
  })
})

describe('createPraxem', () => {
  const anonymous = new Request('http://localhost/api/actions/notes.list', { method: 'POST' })

  it('returns the same runtime for the same singleton key', () => {
    const first = createPraxem({ app: buildApp(), singleton: 'reuse', log: silentSink })
    const second = createPraxem({ app: buildApp(), singleton: 'reuse', log: silentSink })

    expect(second).toBe(first)
    return first.close()
  })

  it('builds a fresh runtime when the singleton is declined', async () => {
    const first = createPraxem({ app: buildApp(), singleton: false, log: silentSink })
    const second = createPraxem({ app: buildApp(), singleton: false, log: silentSink })

    expect(second).not.toBe(first)
    await first.close()
    await second.close()
  })

  it('enqueues through the runner the app declared', async () => {
    const praxem = createPraxem({
      // No runtime handed to the driver, and no half-built reference: the
      // queue is constructible on its own, and a consuming process gets a
      // callback into Praxem when it starts consuming.
      app: buildApp({ enqueue: async () => 'job_1' }),
      singleton: false,
      log: silentSink,
    })

    await praxem.start()

    const created = await praxem.runtime.invoke<{ note: Note }>(
      'notes.create',
      { title: 'x' },
      { principal },
    )
    await expect(
      praxem.runtime.schedule('notes.run', { id: created.output.note.id }, {}, { principal }),
    ).resolves.toBe('job_1')

    await praxem.close()
  })

  it('uses one principal resolver for every way in', async () => {
    const praxem = createPraxem({
      app: buildApp(),
      singleton: false,
      log: silentSink,
      principal: (request) =>
        request.headers.get('x-anonymous') === '1'
          ? { orgId: 'org_1' }
          : { orgId: 'org_1', userId: 'demo' },
    })

    // The same resolver the HTTP surface uses is the one a socket session can
    // ask — which is what stopped the two disagreeing about a header.
    const request = new Request('http://localhost/api/actions/notes.list', {
      method: 'POST',
      headers: { 'x-anonymous': '1' },
    })
    await expect(praxem.principal(request)).resolves.toEqual({ orgId: 'org_1' })
    await expect(praxem.principal(anonymous)).resolves.toEqual({ orgId: 'org_1', userId: 'demo' })

    await praxem.close()
  })

  it('serves actions over the mounted prefix', async () => {
    const praxem = createPraxem({
      app: buildApp(),
      singleton: false,
      log: silentSink,
      prefix: '/praxem',
      principal: () => principal,
    })

    const response = await praxem.routes.POST(
      new Request('http://localhost/praxem/actions/notes.create', {
        method: 'POST',
        body: JSON.stringify({ title: 'mounted' }),
      }),
    )

    expect(response.status).toBe(200)
    await praxem.close()
  })

  it('says so once when storage and principal were not supplied', () => {
    const warnings: string[] = []
    const praxem = createPraxem({
      app: buildApp(),
      singleton: false,
      log: (record) => warnings.push(record.message),
    })

    expect(warnings.filter((message) => message.includes('No storage'))).toHaveLength(1)
    expect(warnings.filter((message) => message.includes('No principal resolver'))).toHaveLength(1)
    return praxem.close()
  })

  it('retries a projection that failed to deliver, without a second invocation', async () => {
    const outbox = createMemoryOutbox()
    let failures = 2
    const delivered: string[] = []

    const storage: Storage = {
      ...memoryStorage(),
      outbox,
      backplane: {
        publish: async (topic: string) => {
          if (failures-- > 0) throw new Error('backplane unavailable')
          delivered.push(topic)
        },
        subscribe: async () => ({ close: async () => {} }),
      },
    }

    const praxem = createPraxem({
      app: buildApp(),
      singleton: false,
      storage,
      log: silentSink,
      projectionRetryMs: 5,
    })

    await praxem.start()
    await praxem.runtime.invoke('notes.create', { title: 'retried' }, { principal })

    // Nothing else calls the runtime: the loop is what gets this delivered.
    await vi.waitFor(() => expect(delivered.length).toBeGreaterThan(0), { timeout: 1000 })
    await praxem.close()
  })

  it('closes the runner and the storage it was given', async () => {
    const closed: string[] = []
    const storage: Storage = { ...memoryStorage(), close: async () => void closed.push('storage') }

    const praxem = createPraxem({
      app: buildApp({
        enqueue: async () => 'job_1',
        onStop: () => void closed.push('jobs'),
      }),
      singleton: 'closing',
      storage,
      log: silentSink,
    })

    await praxem.start()
    await praxem.close()
    expect(closed).toEqual(['jobs', 'storage'])

    // And the key is released, so the next call builds rather than handing back
    // a runtime whose connections are gone.
    const next = createPraxem({ app: buildApp(), singleton: 'closing', log: silentSink })
    expect(next).not.toBe(praxem)
    await next.close()
  })
})

describe('Orchestrator facilities', () => {
  it('reads the transcript from the log rather than from whoever asked', async () => {
    const { runtime } = setup()
    const threads = createThreadRuntime(runtime)

    await threads.send({
      threadId: 'thread_history',
      principal,
      message: { parts: [{ type: 'text', text: 'first question' }] },
    })

    const said = await runtime.transcript('thread_history')

    // Both turns, in order, with the reply's deltas folded back into one.
    expect(said.map((message) => message.role)).toEqual(['user', 'assistant'])
    expect(said[0]?.text).toBe('first question')
    expect(said[1]?.text).toBe('heard: first question')
  })

  it('binds tools to the invocation asking for them', async () => {
    const { runtime } = setup()
    let names: string[] = []

    const inspecting = definePlugin({
      id: 'inspect',
      actions: (action) => ({
        look: action({
          execute: async (_input, ctx) => {
            const tools = await ctx.tools({ filter: (tool) => tool.id.startsWith('inspect.') })
            names = tools.map((t) => t.id)
            return true
          },
        }),
      }),
    })

    const withTools = createRuntime({
      app: defineApp({ plugins: [inspecting] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })

    await withTools.invoke('inspect.look', undefined, { principal })
    expect(names).toEqual(['inspect.look'])
    void runtime
  })

  it('answers with an empty transcript outside a thread', async () => {
    const { runtime } = setup()
    let seen: unknown

    const asking = definePlugin({
      id: 'asking',
      actions: (action) => ({
        history: action({
          execute: async (_input, ctx) => {
            seen = await ctx.transcript()
            return true
          },
        }),
      }),
    })

    const headless = createRuntime({
      app: defineApp({ plugins: [asking] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })

    // Not an error: the same action has to stay runnable from a job and a cron.
    await headless.invoke('asking.history', undefined, { principal })
    expect(seen).toEqual([])
    void runtime
  })
})

describe('textStream', () => {
  const drain = async (source: AsyncIterable<unknown>) => {
    const out: unknown[] = []
    for await (const item of source) out.push(item)
    return out
  }

  async function* chunks(...items: TextChunk[]): AsyncIterable<TextChunk> {
    for (const item of items) yield item
  }

  it('appends a run of deltas under one part id', async () => {
    let next = 0
    const written = await drain(
      textStream(
        chunks(
          { type: 'text-start' },
          { type: 'text-delta', text: 'Hel' },
          { type: 'text-delta', text: 'lo' },
        ),
        { partId: () => `part_${++next}` },
      ),
    )

    expect(written).toEqual([
      { type: 'text', delta: 'Hel', id: 'part_1' },
      { type: 'text', delta: 'lo', id: 'part_1' },
    ])
  })

  it('starts a new part after the previous run ends', async () => {
    let next = 0
    const written = (await drain(
      textStream(
        chunks(
          { type: 'text-start' },
          { type: 'text-delta', text: 'one' },
          { type: 'text-end' },
          { type: 'text-start' },
          { type: 'text-delta', text: 'two' },
        ),
        { partId: () => `part_${++next}` },
      ),
    )) as Array<{ id: string }>

    expect(written.map((write) => write.id)).toEqual(['part_1', 'part_2'])
  })

  it('throws rather than writing the failure as text', async () => {
    await expect(
      drain(
        textStream(chunks({ type: 'error', error: new Error('model refused') }), {
          partId: () => 'part_1',
        }),
      ),
    ).rejects.toThrow('model refused')
  })
})

describe('Thread access', () => {
  /** An app whose conversation only its creator may read, join, add to or stop. */
  function guardedApp() {
    const guarded = definePlugin({
      id: 'guarded',
      actions: (action) => ({
        reply: action({
          input: z.object({ text: z.string() }),
          output: z.object({ answered: z.literal(true) }),
          execute: async () => ({ answered: true as const }),
        }),
      }),
      threads: (thread, plugin) => ({
        conversation: thread({
          messages: { action: plugin.actions.reply },
          access: {
            read: ({ principal }) => principal.userId === 'owner',
            participate: ({ principal }) => principal.userId === 'owner',
            stop: ({ principal }) => principal.userId === 'owner',
          },
        }),
      }),
    })

    return createRuntime({
      app: defineApp({ plugins: [guarded] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })
  }

  const owner = { orgId: 'org_1', userId: 'owner' }
  const stranger = { orgId: 'org_1', userId: 'stranger' }

  it('refuses to replay a thread the policy will not let the caller read', async () => {
    const runtime = guardedApp()
    const threads = createThreadRuntime(runtime)
    await threads.send({
      threadId: 'thread_private',
      principal: owner,
      message: { parts: [{ type: 'text', text: 'a secret' }] },
    })

    const frames: ServerFrame[] = []
    const session = createSession({
      runtime,
      threads,
      principal: stranger,
      send: (frame) => frames.push(frame),
    })

    await session.handle({ t: 'topic.join', topic: runtime.topics.thread('thread_private') })

    // Refused before anything is subscribed or replayed: no history, no
    // `topic.ready`, and nothing that would arrive later either.
    expect(frames).toEqual([
      { t: 'error', code: 'forbidden', message: 'Not allowed to observe "thread/thread_private"' },
    ])

    await threads.send({
      threadId: 'thread_private',
      principal: owner,
      message: { parts: [{ type: 'text', text: 'and another' }] },
    })
    expect(frames.filter((frame) => frame.t === 'thread.event')).toHaveLength(0)
  })

  it('lets the owner join the same thread', async () => {
    const runtime = guardedApp()
    const threads = createThreadRuntime(runtime)
    await threads.send({
      threadId: 'thread_mine',
      principal: owner,
      message: { parts: [{ type: 'text', text: 'hello' }] },
    })

    const frames: ServerFrame[] = []
    const session = createSession({
      runtime,
      threads,
      principal: owner,
      send: (frame) => frames.push(frame),
    })

    await session.handle({ t: 'topic.join', topic: runtime.topics.thread('thread_mine') })
    expect(frames.some((frame) => frame.t === 'topic.ready')).toBe(true)
    expect(frames.some((frame) => frame.t === 'error')).toBe(false)
  })

  it('does not disclose a thread to a caller who joined its id before creation', async () => {
    const runtime = guardedApp()
    const frames: ServerFrame[] = []
    const threads = createThreadRuntime(runtime)
    const session = createSession({
      runtime,
      threads,
      principal: stranger,
      send: (frame) => frames.push(frame),
    })

    // The ordinary flow: a client joins the topic before its first send creates
    // the thread. Refusing here would break that for the legitimate creator.
    await session.handle({ t: 'topic.join', topic: runtime.topics.thread('thread_unborn') })
    expect(frames.some((frame) => frame.t === 'topic.ready')).toBe(true)

    await threads.send({
      threadId: 'thread_unborn',
      principal: owner,
      message: { parts: [{ type: 'text', text: 'not yours' }] },
    })
    await Promise.resolve()

    expect(frames.filter((frame) => frame.t === 'thread.event')).toHaveLength(0)
    expect(frames.at(-1)).toEqual({
      t: 'error',
      code: 'forbidden',
      message: 'Not allowed to observe "thread/thread_unborn"',
    })
  })

  it('refuses to stop work the policy will not let the caller stop', async () => {
    const runtime = guardedApp()
    const threads = createThreadRuntime(runtime)
    await threads.send({
      threadId: 'thread_running',
      principal: owner,
      message: { parts: [{ type: 'text', text: 'go' }] },
    })

    await expect(threads.stop({ threadId: 'thread_running', principal: stranger })).rejects.toThrow(
      /Not allowed to stop thread/,
    )
  })

  it('refuses a stop before revealing whether there was anything running', async () => {
    const runtime = guardedApp()
    const threads = createThreadRuntime(runtime)
    await threads.send({
      threadId: 'thread_idle',
      principal: owner,
      message: { parts: [{ type: 'text', text: 'done already' }] },
    })

    // `false` would say "nothing to stop" — a fact about someone else's thread.
    await expect(threads.stop({ threadId: 'thread_idle', principal: stranger })).rejects.toThrow(
      /Not allowed to stop/,
    )
  })

  it('leaves an unknown thread stoppable, since nothing exists to protect', async () => {
    const runtime = guardedApp()
    await expect(
      createThreadRuntime(runtime).stop({ threadId: 'thread_nothing', principal: stranger }),
    ).resolves.toBe(false)
  })
})

describe('Provisional join boundary', () => {
  /**
   * The narrow window: a thread that does not exist when the join reads the
   * store, but is written to while that join's replay is still running. The
   * replay then carries the very events the subscription is holding live copies
   * of, and the release has to drop them rather than send them twice.
   */
  it('releases held frames after the replay, without re-sending what it carried', async () => {
    const open = { read: () => true, participate: () => true, stop: () => true }
    const plugin = definePlugin({
      id: 'window',
      actions: (action) => ({
        reply: action({
          input: z.object({ text: z.string() }),
          output: z.object({ ok: z.literal(true) }),
          execute: async () => ({ ok: true as const }),
        }),
      }),
      threads: (thread, self) => ({
        conversation: thread({ messages: { action: self.actions.reply }, access: open }),
      }),
    })

    const inner = createMemoryThreadStore()

    // `get` lies once, exactly as reality would: the thread genuinely did not
    // exist when the join looked. `readFrom` stalls, holding the replay open
    // while the thread is written to.
    let lied = false
    let openGate!: () => void
    const gate = new Promise<void>((resolve) => {
      openGate = resolve
    })

    const racing: ThreadStore = {
      ...inner,
      get: async (threadId) => {
        if (!lied) {
          lied = true
          return null
        }
        return inner.get(threadId)
      },
      // Parked here rather than on `readFrom`: this is what the replay consults
      // first, and on a thread with no events yet it is where the replay would
      // otherwise decide there is nothing to send.
      describeResume: async (threadId, cursor) => {
        await gate
        return inner.describeResume(threadId, cursor)
      },
    }

    const runtime = createRuntime({
      app: defineApp({ plugins: [plugin] }),
      backplane: createMemoryBackplane(),
      threads: racing,
      log: silentSink,
    })
    const threads = createThreadRuntime(runtime)
    const caller = { orgId: 'org_1', userId: 'someone' }

    const frames: ServerFrame[] = []
    const session = createSession({
      runtime,
      threads,
      principal: caller,
      send: (frame) => frames.push(frame),
    })

    // The join starts and parks inside its replay.
    const joining = session.handle({
      t: 'topic.join',
      topic: runtime.topics.thread('thread_window'),
    })
    await new Promise((resolve) => setTimeout(resolve, 10))

    // A whole turn lands while the replay is parked: every event is published
    // live (and held) AND written to the log the replay is about to read.
    await threads.send({
      threadId: 'thread_window',
      principal: caller,
      message: { parts: [{ type: 'text', text: 'during the join' }] },
    })

    openGate()
    await joining
    await new Promise((resolve) => setTimeout(resolve, 20))

    const kinds = frames.map((frame) => frame.t)
    const ready = kinds.indexOf('topic.ready')
    const events = frames.filter(
      (frame): frame is Extract<ServerFrame, { t: 'thread.event' }> => frame.t === 'thread.event',
    )
    expect(ready).toBeGreaterThanOrEqual(0)
    expect(events.length).toBeGreaterThan(0)

    // Each event exactly once. The replay carried them, so the held live copies
    // must be dropped — sending them again would move the boundary the ack
    // claims to mark.
    const cursors = events.map((frame) => frame.cursor).filter(Boolean)
    expect(new Set(cursors).size).toBe(cursors.length)
  })
})

describe('Lifecycle', () => {
  const order: string[] = []

  function plugin(id: string, hooks: { fail?: boolean } = {}) {
    return definePlugin({
      id,
      actions: (action) => ({ noop: action({ effect: 'read', execute: async () => true }) }),
      onStart: async () => {
        if (hooks.fail) throw new Error(`${id} could not open`)
        order.push(`start:${id}`)
      },
      onStop: async () => void order.push(`stop:${id}`),
    })
  }

  beforeEach(() => {
    order.length = 0
  })

  it('starts the app before its plugins and stops it after', async () => {
    const app = defineApp({
      plugins: [plugin('one'), plugin('two')],
      onStart: async () => void order.push('start:app'),
      onStop: async () => void order.push('stop:app'),
    })

    const praxem = createPraxem({ app, singleton: false, log: silentSink })
    expect(praxem.running).toBe(false)

    await praxem.start()
    expect(praxem.running).toBe(true)
    await praxem.close()

    // Outer opens first and closes last, the same nesting the app's middleware
    // already has.
    expect(order).toEqual([
      'start:app',
      'start:one',
      'start:two',
      'stop:two',
      'stop:one',
      'stop:app',
    ])
    expect(praxem.running).toBe(false)
  })

  it('leaves nothing running when a start hook fails', async () => {
    const app = defineApp({
      plugins: [plugin('one'), plugin('broken', { fail: true }), plugin('three')],
    })
    const praxem = createPraxem({ app, singleton: false, log: silentSink })

    await expect(praxem.start()).rejects.toThrow(/Starting "broken" failed, so nothing is running/)

    // The one that did start was stopped; the one after never started.
    expect(order).toEqual(['start:one', 'stop:one'])
    expect(praxem.running).toBe(false)
    await praxem.close()
  })

  it('starts once when the host starts twice', async () => {
    const praxem = createPraxem({
      app: defineApp({ plugins: [plugin('once')] }),
      singleton: false,
      log: silentSink,
    })

    await Promise.all([praxem.start(), praxem.start()])
    await praxem.start()

    expect(order).toEqual(['start:once'])
    await praxem.close()
  })

  it('makes every concurrent starter wait for readiness', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const praxem = createPraxem({
      app: defineApp({
        plugins: [
          definePlugin({
            id: 'slow',
            onStart: () => gate,
          }),
        ],
      }),
      singleton: false,
      log: silentSink,
    })

    const first = praxem.start()
    const second = praxem.start()
    let ready = false
    void second.then(() => {
      ready = true
    })
    await Promise.resolve()
    expect(ready).toBe(false)

    release()
    await Promise.all([first, second])
    expect(ready).toBe(true)
    await praxem.close()
  })

  it('starts storage once and includes it in the shared readiness barrier', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let starts = 0
    const storage: Storage = {
      ...memoryStorage(),
      start: async () => {
        starts += 1
        await gate
      },
    }
    const praxem = createPraxem({
      app: defineApp({ plugins: [] }),
      storage,
      singleton: false,
      log: silentSink,
    })

    const first = praxem.start()
    const second = praxem.start()
    expect(starts).toBe(1)
    release()
    await Promise.all([first, second])
    expect(starts).toBe(1)
    await praxem.close()
  })

  it('aborts storage startup and never enters plugin hooks when close races it', async () => {
    const events: string[] = []
    const storage: Storage = {
      ...memoryStorage(),
      start: ({ signal }) =>
        new Promise<void>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              events.push('storage:aborted')
              reject(signal.reason)
            },
            { once: true },
          )
        }),
      close: async () => void events.push('storage:closed'),
    }
    const praxem = createPraxem({
      app: defineApp({
        plugins: [
          definePlugin({
            id: 'must-not-start',
            onStart: () => void events.push('plugin:started'),
          }),
        ],
      }),
      storage,
      singleton: false,
      log: silentSink,
    })

    const starting = praxem.start()
    const closing = praxem.close()
    await expect(starting).rejects.toThrow(/closing/i)
    await closing
    expect(events).toEqual(['storage:aborted', 'storage:closed'])
    expect(praxem.running).toBe(false)
  })

  it('waits for an in-flight start to unwind before close completes', async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const startedHook = new Promise<void>((resolve) => {
      entered = resolve
    })
    const praxem = createPraxem({
      app: defineApp({
        plugins: [
          definePlugin({
            id: 'slow-close',
            onStart: () => {
              entered()
              return gate
            },
            onStop: () => void order.push('stop:slow-close'),
          }),
        ],
      }),
      singleton: false,
      log: silentSink,
    })

    const starting = praxem.start()
    await startedHook
    const closing = praxem.close()
    let closed = false
    void closing.then(() => {
      closed = true
    })
    await Promise.resolve()
    expect(closed).toBe(false)

    release()
    await expect(starting).rejects.toThrow(/operation was aborted/i)
    await closing
    expect(order).toContain('stop:slow-close')
    expect(praxem.running).toBe(false)
  })

  it('attempts every framework cleanup and makes concurrent closers wait', async () => {
    const released: string[] = []
    let releaseStorage!: () => void
    let storageEntered!: () => void
    const storageGate = new Promise<void>((resolve) => {
      releaseStorage = resolve
    })
    const storageStarted = new Promise<void>((resolve) => {
      storageEntered = resolve
    })
    const records: LogRecord[] = []
    const praxem = createPraxem({
      // The queue stops through the lifecycle now, so a driver that refuses to
      // close is warned about and stepped over — the same treatment a plugin's
      // failing stop hook gets, rather than the duck-typed close that used to
      // aggregate into the caller's error.
      app: buildApp({
        enqueue: async () => 'job',
        onStop: () => {
          released.push('jobs')
          throw new Error('jobs would not close')
        },
      }),
      singleton: false,
      log: (record) => void records.push(record),
      storage: {
        ...memoryStorage(),
        close: async () => {
          released.push('storage')
          storageEntered()
          await storageGate
          throw new Error('storage would not close')
        },
      },
    })

    await praxem.start()
    const first = praxem.close()
    const second = praxem.close()
    let closed = false
    void second.catch(() => {
      closed = true
    })
    await storageStarted
    // The queue released before storage, and its failure did not stop storage
    // from being tried — which is the property that keeps a process exiting.
    expect(released).toEqual(['jobs', 'storage'])
    // The cause travels as `error` rather than being flattened into the
    // sentence, so a sink can keep the stack and a collector can group on the
    // event without parsing prose.
    const failed = records.find((record) => record.event === 'lifecycle.stop-failed')
    expect(failed?.fields['resource']).toBe('runner background')
    expect((failed?.error as Error).message).toBe('jobs would not close')
    expect(closed).toBe(false)

    releaseStorage()
    await expect(first).rejects.toThrow(/resources failed to close/)
    await expect(second).rejects.toThrow(/resources failed to close/)
    expect(closed).toBe(true)
  })

  it('keeps stopping after a stop hook throws', async () => {
    const noisy = definePlugin({
      id: 'noisy',
      actions: (action) => ({ noop: action({ effect: 'read', execute: async () => true }) }),
      onStop: async () => {
        throw new Error('release failed')
      },
    })

    const warnings: string[] = []
    const praxem = createPraxem({
      app: defineApp({ plugins: [plugin('first'), noisy] }),
      singleton: false,
      log: (record) => warnings.push(record.message),
    })

    await praxem.start()
    await praxem.close()

    // One plugin failing to release must not strand the rest, or the process
    // never exits.
    expect(order).toEqual(['start:first', 'stop:first'])
    expect(warnings.some((message) => message.includes('Stopping "noisy" failed'))).toBe(true)
  })

  it('aborts the shutdown signal so long-lived work can unwind', async () => {
    let signalled = false
    const watching = definePlugin({
      id: 'watching',
      actions: (action) => ({ noop: action({ effect: 'read', execute: async () => true }) }),
      onStart: ({ signal }) => {
        signal.addEventListener('abort', () => {
          signalled = true
        })
      },
    })

    const praxem = createPraxem({
      app: defineApp({ plugins: [watching] }),
      singleton: false,
      log: silentSink,
    })
    await praxem.start()
    expect(signalled).toBe(false)

    await praxem.close()
    expect(signalled).toBe(true)
  })

  it('hands a hook the runtime, and no ambient identity', async () => {
    let seen: unknown
    const seeding = definePlugin({
      id: 'seeding',
      actions: (action) => ({ noop: action({ effect: 'read', execute: async () => 'ran' }) }),
      onStart: async ({ runtime }) => {
        // A hook doing domain work names who it runs as. Nothing supplies one.
        seen = await runtime.invoke('seeding.noop', undefined, {
          principal: { orgId: 'system' },
        })
      },
    })

    const praxem = createPraxem({
      app: defineApp({ plugins: [seeding] }),
      singleton: false,
      log: silentSink,
    })
    await praxem.start()

    expect(seen).toMatchObject({ output: 'ran' })
    await praxem.close()
  })
})

describe('Storage lifecycle', () => {
  it('opens storage before any plugin hook runs', async () => {
    const order: string[] = []
    const praxem = createPraxem({
      app: defineApp({
        plugins: [
          definePlugin({
            id: 'needs-storage',
            onStart: () => void order.push('plugin'),
          }),
        ],
      }),
      singleton: false,
      log: silentSink,
      storage: { ...memoryStorage(), start: async () => void order.push('storage') },
    })

    await praxem.start()
    // A plugin reaching for a store must not find an unconnected one.
    expect(order).toEqual(['storage', 'plugin'])
    await praxem.close()
  })

  it('fails the boot when storage cannot be opened', async () => {
    const praxem = createPraxem({
      app: defineApp({ plugins: [] }),
      singleton: false,
      log: silentSink,
      storage: {
        ...memoryStorage(),
        start: async () => {
          throw new Error('redis unreachable')
        },
      },
    })

    // Better than coming up and failing the first request: a deploy that does
    // not start is visible, one that starts broken is not.
    await expect(praxem.start()).rejects.toThrow(/redis unreachable/)
    expect(praxem.running).toBe(false)
  })
})

describe('Cancellation across processes', () => {
  /**
   * Two runtimes over one backplane and one thread store — a web instance and a
   * worker. The stop arrives at the instance that is *not* running the turn,
   * which is the arrangement from the moment a worker leaves the web process.
   */
  function twoProcesses() {
    const backplane = createMemoryBackplane()
    const threads = createMemoryThreadStore()
    const build = () => createRuntime({ app: buildApp(), backplane, threads, log: silentSink })

    const worker = build()
    const web = build()
    return {
      worker: { runtime: worker, threads: createThreadRuntime(worker) },
      web: { runtime: web, threads: createThreadRuntime(web) },
    }
  }

  const started = async (runtime: Runtime, threadId: string) =>
    vi.waitFor(async () => {
      const events = await runtime.threadStore.readFrom(threadId)
      expect(events.some(({ event }) => event.type === 'message.part')).toBe(true)
    })

  it('stops a turn running in another process', async () => {
    const { worker, web } = twoProcesses()

    const running = worker.threads.send({
      threadId: 'thread_remote',
      principal,
      message: { parts: [{ type: 'command', action: 'notes.forever', input: {} }] },
    })
    await started(worker.runtime, 'thread_remote')

    // The web instance holds no turn for this thread in its own map. Before
    // cancellation crossed the backplane this stopped nothing, silently.
    await expect(web.threads.stop({ threadId: 'thread_remote', principal })).resolves.toBe(true)
    await running

    const events = await web.runtime.threadStore.readFrom('thread_remote')
    const statuses = events.flatMap(({ event }) =>
      event.type === 'message.part' && event.part.name === 'action'
        ? [(event.part.data as { status: string }).status]
        : [],
    )
    expect(statuses.at(-1)).toBe('failed')
  })

  it('reaches only the thread it names', async () => {
    const { worker, web } = twoProcesses()

    const running = worker.threads.send({
      threadId: 'thread_untouched',
      principal,
      message: { parts: [{ type: 'command', action: 'notes.forever', input: {} }] },
    })
    await started(worker.runtime, 'thread_untouched')

    await web.threads.stop({ threadId: 'thread_elsewhere', principal })
    await new Promise((resolve) => setTimeout(resolve, 30))

    const events = await web.runtime.threadStore.readFrom('thread_untouched')
    expect(events.some(({ event }) => event.type === 'message.failed')).toBe(false)

    await web.threads.stop({ threadId: 'thread_untouched', principal })
    await running
  })

  it('reconciles a cancellation whose notification was lost', async () => {
    const live = createMemoryBackplane()
    const store = createMemoryThreadStore()
    const withoutControlNotifications: Backplane = {
      subscribe: live.subscribe,
      async publish(topic, message) {
        if (message.t !== 'thread.cancel') await live.publish(topic, message)
      },
    }
    const workerRuntime = createRuntime({
      app: buildApp(),
      backplane: withoutControlNotifications,
      threads: store,
      log: silentSink,
    })
    const webRuntime = createRuntime({
      app: buildApp(),
      backplane: withoutControlNotifications,
      threads: store,
      log: silentSink,
    })
    const worker = createThreadRuntime(workerRuntime, { cancellationPollMs: 5 })
    const web = createThreadRuntime(webRuntime)

    const running = worker.send({
      threadId: 'thread_lost_notification',
      principal,
      message: { parts: [{ type: 'command', action: 'notes.forever', input: {} }] },
    })
    await started(workerRuntime, 'thread_lost_notification')

    await expect(web.stop({ threadId: 'thread_lost_notification', principal })).resolves.toBe(true)
    await running

    const events = await store.readFrom('thread_lost_notification')
    expect(events.some(({ event }) => event.type === 'message.failed')).toBe(true)
  })

  it('cleans up a turn when its control subscription cannot be acquired', async () => {
    const live = createMemoryBackplane()
    const frames: ServerFrame[] = []
    const backplane: Backplane = {
      async publish(topic, message) {
        if (isClientBound(message)) frames.push(message)
        await live.publish(topic, message)
      },
      subscribe(topic, handler) {
        if (topic.startsWith('control/')) return Promise.reject(new Error('control unavailable'))
        return live.subscribe(topic, handler)
      },
    }
    const runtime = createRuntime({
      app: buildApp(),
      backplane,
      threads: createMemoryThreadStore(),
      log: silentSink,
    })

    await createThreadRuntime(runtime).send({
      threadId: 'thread_subscription_failure',
      principal,
      message: { parts: [{ type: 'command', action: 'notes.forever', input: {} }] },
    })

    const statuses = frames.flatMap((frame) =>
      frame.t === 'thread.status' ? [frame.status.running] : [],
    )
    expect(statuses.at(-1)).toBe(false)
    const events = await runtime.threadStore.readFrom('thread_subscription_failure')
    expect(events.some(({ event }) => event.type === 'message.failed')).toBe(true)
  })

  it('never lets a client observe the control plane', async () => {
    const { web } = twoProcesses()
    const frames: ServerFrame[] = []
    const session = createSession({
      runtime: web.runtime,
      threads: web.threads,
      principal,
      send: (frame) => frames.push(frame),
    })

    // Not a policy decision: a control topic carries instructions between
    // processes, and joining it would reveal when work is cancelled and by whom.
    await session.handle({
      t: 'topic.join',
      topic: web.runtime.topics.control('thread_control'),
    })

    expect(frames).toEqual([
      {
        t: 'error',
        code: 'forbidden',
        message: 'Not allowed to observe "control/thread/thread_control"',
      },
    ])
  })
})

describe('Turn lease', () => {
  /** Two runtimes over one store and backplane: a web instance and a worker. */
  function twoProcesses(options?: { turnLeaseMs?: number; turnWaitMs?: number }) {
    const backplane = createMemoryBackplane()
    const store = createMemoryThreadStore()
    const build = () =>
      createRuntime({ app: buildApp(), backplane, threads: store, log: silentSink })

    const a = build()
    const b = build()
    return {
      store,
      a: { runtime: a, threads: createThreadRuntime(a, options ?? {}) },
      b: { runtime: b, threads: createThreadRuntime(b, options ?? {}) },
    }
  }

  it('will not let two processes run one thread at once', async () => {
    const { a, b } = twoProcesses({ turnWaitMs: 200 })

    const first = a.threads.send({
      threadId: 'thread_leased',
      principal,
      message: { parts: [{ type: 'command', action: 'notes.forever', input: {} }] },
    })
    await vi.waitFor(async () => {
      const events = await a.runtime.threadStore.readFrom('thread_leased')
      expect(events.some(({ event }) => event.type === 'message.part')).toBe(true)
    })

    // The other process holds no local queue for this thread, so nothing in
    // memory stops it. The lease does — and it waits rather than refusing,
    // because a second message on a busy thread is ordinary use.
    await expect(
      b.threads.send({
        threadId: 'thread_leased',
        principal,
        message: { parts: [{ type: 'text', text: 'me too' }] },
      }),
    ).rejects.toThrow(/running a turn elsewhere/)

    const whileFirstRuns = await a.runtime.threadStore.readFrom('thread_leased')
    expect(
      whileFirstRuns.filter(
        ({ event }) => event.type === 'message.started' && event.role === 'assistant',
      ),
    ).toHaveLength(1)

    await a.threads.stop({ threadId: 'thread_leased', principal })
    await first
  })

  it('runs the waiting turn once the lease is released', async () => {
    const { a, b } = twoProcesses({ turnWaitMs: 5_000 })

    const first = a.threads.send({
      threadId: 'thread_handover',
      principal,
      message: { parts: [{ type: 'command', action: 'notes.forever', input: {} }] },
    })
    await vi.waitFor(async () => {
      const events = await a.runtime.threadStore.readFrom('thread_handover')
      expect(events.some(({ event }) => event.type === 'message.part')).toBe(true)
    })

    const waiting = b.threads.send({
      threadId: 'thread_handover',
      principal,
      message: { parts: [{ type: 'text', text: 'after you' }] },
    })

    await a.threads.stop({ threadId: 'thread_handover', principal })
    await first
    await waiting

    // Both turns ran, in order, in different processes.
    const events = await a.runtime.threadStore.readFrom('thread_handover')
    const roles = events.flatMap(({ event }) =>
      event.type === 'message.started' ? [event.role] : [],
    )
    expect(roles.filter((role) => role === 'assistant')).toHaveLength(2)
  })

  it('takes over a lease whose holder stopped renewing it', async () => {
    const { store } = twoProcesses()

    // A process that died mid-turn: it holds the lease and will never renew.
    await store.acquireTurn('thread_dead', { holder: 'dead_process', leaseMs: 40 })
    expect(
      await store.acquireTurn('thread_dead', { holder: 'live', leaseMs: 1000 }),
    ).toBeUndefined()

    await new Promise((resolve) => setTimeout(resolve, 60))

    // A thread nobody can ever run again is worse than a turn that ran twice.
    expect(await store.acquireTurn('thread_dead', { holder: 'live', leaseMs: 1000 })).toMatchObject(
      {
        holder: 'live',
      },
    )
  })

  it('refuses to renew or release a lease that was taken over', async () => {
    const { store } = twoProcesses()

    const first = await store.acquireTurn('thread_fenced', { holder: 'first', leaseMs: 30 })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(first).toBeDefined()
    expect(
      await store.acquireTurn('thread_fenced', { holder: 'second', leaseMs: 1000 }),
    ).toMatchObject({ holder: 'second' })

    // The original may still be alive and slow. Renewing would extend somebody
    // else's lease; releasing would hand the thread away while they run it.
    expect(await store.renewTurn('thread_fenced', first!, 1000)).toBe(false)
    await store.releaseTurn('thread_fenced', first!)
    expect(
      await store.acquireTurn('thread_fenced', { holder: 'third', leaseMs: 1000 }),
    ).toBeUndefined()
  })

  it('stops a turn whose lease was taken from under it', async () => {
    const inner = createMemoryThreadStore()
    let renewals = 0
    const losesTheLease: ThreadStore = {
      ...inner,
      async renewTurn(threadId, lease, leaseMs) {
        renewals += 1
        // The heartbeat is refused, which is what a holder sees after its lease
        // lapsed and somebody else took it.
        if (renewals > 1) return false
        return inner.renewTurn(threadId, lease, leaseMs)
      },
    }

    const runtime = createRuntime({
      app: buildApp(),
      backplane: createMemoryBackplane(),
      threads: losesTheLease,
      log: silentSink,
    })
    const threads = createThreadRuntime(runtime, { turnLeaseMs: 30 })

    // A refused renewal means another process is running this thread now.
    // Continuing would write into a transcript that process believes it owns,
    // and both would be half right.
    await threads.send({
      threadId: 'thread_stolen',
      principal,
      message: { parts: [{ type: 'command', action: 'notes.forever', input: {} }] },
    })

    const events = await runtime.threadStore.readFrom('thread_stolen')
    expect(events.some(({ event }) => event.type === 'message.failed')).toBe(true)
  })
})

describe('Praxem.run', () => {
  it('starts, waits, and closes when its signal aborts', async () => {
    const order: string[] = []
    const praxem = createPraxem({
      app: defineApp({
        plugins: [
          definePlugin({
            id: 'served',
            onStart: () => void order.push('start'),
            onStop: () => void order.push('stop'),
          }),
        ],
      }),
      singleton: false,
      log: silentSink,
    })

    const controller = new AbortController()
    const running = praxem.run({ signal: controller.signal, signals: [] })

    await vi.waitFor(() => expect(praxem.running).toBe(true))
    expect(order).toEqual(['start'])

    controller.abort()
    await running

    // Resolves only once shutdown is complete, so a caller that exits when this
    // returns exits after the connections are released rather than during.
    expect(order).toEqual(['start', 'stop'])
    expect(praxem.running).toBe(false)
  })

  it('returns immediately when its signal has already aborted', async () => {
    const praxem = createPraxem({
      app: defineApp({ plugins: [] }),
      singleton: false,
      log: silentSink,
    })

    await praxem.run({ signal: AbortSignal.abort(), signals: [] })
    expect(praxem.running).toBe(false)
  })

  it('shuts down once when told to stop twice', async () => {
    let stops = 0
    const praxem = createPraxem({
      app: defineApp({
        plugins: [definePlugin({ id: 'twice', onStop: () => void (stops += 1) })],
      }),
      singleton: false,
      log: silentSink,
    })

    const controller = new AbortController()
    const running = praxem.run({ signal: controller.signal, signals: [] })
    await vi.waitFor(() => expect(praxem.running).toBe(true))

    // An impatient second Ctrl-C must not start a second shutdown.
    controller.abort()
    controller.abort()
    await running

    expect(stops).toBe(1)
  })
})

describe('Praxem.run shutdown sources', () => {
  it('resolves when close() is called from somewhere else', async () => {
    const praxem = createPraxem({
      app: defineApp({ plugins: [definePlugin({ id: 'external' })] }),
      singleton: false,
      log: silentSink,
    })

    const running = praxem.run({ signal: new AbortController().signal, signals: [] })
    await vi.waitFor(() => expect(praxem.running).toBe(true))

    // An HTTP server, a test harness or a failing subsystem can start the
    // shutdown. `run()` has to notice, or the worker waits forever with its
    // listeners still attached to a runtime that is already closed.
    await praxem.close()
    await running
    expect(praxem.running).toBe(false)
  })

  it('refuses a run that nothing could ever stop', async () => {
    const praxem = createPraxem({
      app: defineApp({ plugins: [] }),
      singleton: false,
      log: silentSink,
    })

    // Feature detection turns a configuration mistake into an invisible hang:
    // everything starts, and then the process sits waiting for an event that
    // cannot arrive.
    await expect(praxem.run({ signals: [] })).rejects.toThrow(/no way to be stopped/)
  })

  it('unwinds a startup that was interrupted before it finished', async () => {
    const order: string[] = []
    let release!: () => void
    const slow = new Promise<void>((resolve) => {
      release = resolve
    })

    const controller = new AbortController()
    const praxem = createPraxem({
      app: defineApp({
        plugins: [
          definePlugin({
            id: 'slow-boot',
            onStart: async () => {
              order.push('starting')
              // The shutdown arrives while this is still opening.
              controller.abort()
              await slow
              order.push('started')
            },
            onStop: () => void order.push('stopped'),
          }),
        ],
      }),
      singleton: false,
      log: silentSink,
    })

    const running = praxem.run({ signal: controller.signal, signals: [] })
    await vi.waitFor(() => expect(order).toContain('starting'))
    release()
    await running

    // A signal during startup must not kill the process where it stands: what
    // had started is stopped, and only then does the run resolve.
    expect(order).toEqual(['starting', 'started', 'stopped'])
    expect(praxem.running).toBe(false)
  })

  it('keeps listening while it cleans up, so a second signal cannot kill it', async () => {
    const handlers = new Map<string, Set<() => void>>()
    const host = globalThis as { process?: unknown }
    const original = host.process
    let releaseStop!: () => void
    const slowStop = new Promise<void>((resolve) => {
      releaseStop = resolve
    })

    host.process = {
      on: (signal: string, handler: () => void) => {
        const set = handlers.get(signal) ?? new Set()
        set.add(handler)
        handlers.set(signal, set)
      },
      off: (signal: string, handler: () => void) => handlers.get(signal)?.delete(handler),
    }

    try {
      const praxem = createPraxem({
        app: defineApp({
          plugins: [definePlugin({ id: 'slow-stop', onStop: () => slowStop })],
        }),
        singleton: false,
        log: silentSink,
      })

      const running = praxem.run()
      await vi.waitFor(() => expect(praxem.running).toBe(true))
      expect(handlers.get('SIGTERM')?.size).toBe(1)

      for (const handler of handlers.get('SIGTERM') ?? []) handler()

      // Still listening while close() runs. Removing the handler here would
      // hand the next signal back to Node's default, which terminates the
      // process — killing the very cleanup the first signal asked for.
      expect(handlers.get('SIGTERM')?.size).toBe(1)
      for (const handler of [...(handlers.get('SIGTERM') ?? [])]) handler()

      releaseStop()
      await running

      // Only released once shutdown is finished.
      expect(handlers.get('SIGTERM')?.size).toBe(0)
    } finally {
      host.process = original
    }
  })
})

describe('Host lifecycle hooks', () => {
  it('starts outside the app and stops after it', async () => {
    const order: string[] = []
    const praxem = createPraxem({
      app: defineApp({
        plugins: [
          definePlugin({
            id: 'inner',
            onStart: () => void order.push('plugin start'),
            onStop: () => void order.push('plugin stop'),
          }),
        ],
        onStart: () => void order.push('app start'),
        onStop: () => void order.push('app stop'),
      }),
      singleton: false,
      log: silentSink,
    })

    // Whatever this process is — a worker consuming a queue, a metrics
    // endpoint, a cron — opens first and closes last, around an application
    // that does not know which process it is running in.
    await praxem.start({
      onStart: () => void order.push('host start'),
      onStop: () => void order.push('host stop'),
    })
    await praxem.close()

    expect(order).toEqual([
      'host start',
      'app start',
      'plugin start',
      'plugin stop',
      'app stop',
      'host stop',
    ])
  })

  it('gives a host hook the runtime and a shutdown signal', async () => {
    let seen: { hasRuntime: boolean; aborted: boolean } | undefined
    const praxem = createPraxem({
      app: defineApp({ plugins: [] }),
      singleton: false,
      log: silentSink,
    })

    await praxem.start({
      onStart: ({ runtime, signal }) => {
        seen = { hasRuntime: Boolean(runtime), aborted: signal.aborted }
        // What a queue consumer needs: something to dispatch into, and
        // something that tells it when to stop.
        signal.addEventListener('abort', () => {
          seen = { ...seen!, aborted: true }
        })
      },
    })

    expect(seen).toEqual({ hasRuntime: true, aborted: false })
    await praxem.close()
    expect(seen?.aborted).toBe(true)
  })

  it('carries host hooks through run()', async () => {
    const order: string[] = []
    const praxem = createPraxem({
      app: defineApp({ plugins: [] }),
      singleton: false,
      log: silentSink,
    })

    const controller = new AbortController()
    const running = praxem.run({
      signal: controller.signal,
      signals: [],
      onStart: () => void order.push('consuming'),
      onStop: () => void order.push('stopped consuming'),
    })

    await vi.waitFor(() => expect(order).toEqual(['consuming']))
    controller.abort()
    await running

    expect(order).toEqual(['consuming', 'stopped consuming'])
  })

  it('leaves nothing running when the host hook fails to start', async () => {
    const order: string[] = []
    const praxem = createPraxem({
      app: defineApp({
        plugins: [definePlugin({ id: 'never', onStart: () => void order.push('plugin') })],
      }),
      singleton: false,
      log: silentSink,
    })

    // The host opens first, so a host that cannot open means the application
    // never starts at all.
    await expect(
      praxem.start({
        onStart: () => {
          throw new Error('queue unreachable')
        },
      }),
    ).rejects.toThrow(/queue unreachable/)

    expect(order).toEqual([])
    expect(praxem.running).toBe(false)
  })
})

describe('Principal resolution', () => {
  const request = new Request('http://localhost/api/actions')

  it('uses the resolver the app declared', async () => {
    const praxem = createPraxem({
      app: defineApp({
        plugins: [],
        principal: () => ({ orgId: 'acme', userId: 'u1' }),
      }),
      singleton: false,
      log: silentSink,
    })

    expect(await praxem.principal(request)).toEqual({ orgId: 'acme', userId: 'u1' })
  })

  it('lets the deployment override what the app declared', async () => {
    const praxem = createPraxem({
      app: defineApp({ plugins: [], principal: () => ({ orgId: 'acme' }) }),
      // A test harness or an admin surface substituting one, without rebuilding
      // the app graph — the same nesting host middleware has over the app's.
      principal: () => ({ orgId: 'admin', userId: 'root' }),
      singleton: false,
      log: silentSink,
    })

    expect(await praxem.principal(request)).toEqual({ orgId: 'admin', userId: 'root' })
  })

  it('warns and treats every caller as one tenant when neither declares one', async () => {
    const warnings: string[] = []
    const praxem = createPraxem({
      app: defineApp({ plugins: [] }),
      singleton: false,
      log: (record) => void warnings.push(record.message),
    })

    expect(warnings.some((message) => /No principal resolver/.test(message))).toBe(true)
    expect(await praxem.principal(request)).toEqual({ orgId: 'default' })
  })

  it('does not warn when only the app declares one', () => {
    const warnings: string[] = []
    createPraxem({
      app: defineApp({ plugins: [], principal: () => ({ orgId: 'acme' }) }),
      singleton: false,
      log: (record) => void warnings.push(record.message),
    })

    // The warning exists to catch an app with no identity at all. An app that
    // declared one and a deployment that did not is the intended shape.
    expect(warnings.some((message) => /No principal resolver/.test(message))).toBe(false)
  })
})
