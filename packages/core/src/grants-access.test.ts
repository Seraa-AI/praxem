import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { silentSink } from './logger'
import { createMemoryTransactionalOutbox } from './outbox'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import { resourceStore } from './store'

/** Seraa's `NotePermission`: one row per person a note is shared with. */
const Grant = z.object({ id: z.string(), noteId: z.string(), userId: z.string() })
const Note = z.object({ id: z.string(), title: z.string() })

function setup(options: { perViewer?: boolean } = {}) {
  const grants = new Map<string, z.infer<typeof Grant>>()
  const notes = new Map<string, z.infer<typeof Note>>()
  const table = <T extends { id: string }>(rows: Map<string, T>) => ({
    get: async (id: string) => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    create: async (data: T) => {
      rows.set(data.id, data)
      return data
    },
    update: async (id: string, patch: Partial<T>) => {
      const row = rows.get(id)
      if (!row) throw new Error('missing')
      const next = { ...row, ...patch }
      rows.set(id, next)
      return next
    },
    delete: async (id: string) => void rows.delete(id),
  })

  const app = defineApp({
    plugins: [
      definePlugin({
        id: 'notes',
        store: () => () => ({
          grants: resourceStore('grant', table(grants), { serves: Grant }),
          notes: resourceStore('note', table(notes), { serves: Note }),
        }),
        resources: (resource) => ({
          grant: resource({
            schema: Grant,
            perViewer: options.perViewer ?? false,
            grantsAccess: (grant) => ({ userId: grant.userId }),
          }),
          note: resource({ schema: Note }),
        }),
        actions: (action) => ({
          share: action({
            input: Grant,
            execute: (grant, ctx) => ctx.store.grants.create(grant),
          }),
          revoke: action({
            input: z.object({ id: z.string(), thenFail: z.boolean().optional() }),
            execute: async ({ id, thenFail }, ctx) => {
              await ctx.store.grants.delete(id)
              if (thenFail) throw new Error('the revocation could not be recorded')
            },
          }),
          rename: action({
            input: Note,
            execute: (note, ctx) => ctx.store.notes.create(note),
          }),
        }),
      }),
    ],
  })

  const backplane = createMemoryBackplane()
  const control: unknown[] = []
  void backplane.subscribe('control/sessions', (message) => void control.push(message))
  const { outbox, transactions } = createMemoryTransactionalOutbox()
  const runtime = createRuntime({
    app,
    backplane,
    threads: createMemoryThreadStore(),
    outbox,
    transactions,
    log: silentSink,
  })
  return { runtime, control, grants }
}

const ana = { principal: { orgId: 'acme', userId: 'ana' } }

describe('a record that grants access', () => {
  it('re-checks the sockets of the person a new grant names', async () => {
    const { runtime, control } = setup()
    await runtime.invoke('notes.share', { id: 'g1', noteId: 'n1', userId: 'bob' }, ana)
    await runtime.drainProjections()
    expect(control).toEqual([{ t: 'sessions.revalidate', userId: 'bob' }])
  })

  it('narrows by the grant as written even when watchers are sent no data for it', async () => {
    const { runtime, control } = setup({ perViewer: true })
    await runtime.invoke('notes.share', { id: 'g1', noteId: 'n1', userId: 'bob' }, ana)
    await runtime.drainProjections()
    expect(control).toEqual([{ t: 'sessions.revalidate', userId: 'bob' }])
  })

  it('re-checks every socket when one is deleted, since a deletion names nobody', async () => {
    const { runtime, control, grants } = setup()
    grants.set('g1', { id: 'g1', noteId: 'n1', userId: 'bob' })
    await runtime.invoke('notes.revoke', { id: 'g1' }, ana)
    await runtime.drainProjections()
    expect(control).toEqual([{ t: 'sessions.revalidate' }])
  })

  it('re-checks nothing when the revocation rolls back', async () => {
    const { runtime, control, grants } = setup()
    grants.set('g1', { id: 'g1', noteId: 'n1', userId: 'bob' })
    await expect(
      runtime.invoke('notes.revoke', { id: 'g1', thenFail: true }, ana),
    ).rejects.toThrow()
    await runtime.drainProjections()
    expect(control).toEqual([])
  })

  it('leaves sockets alone for a record that grants nothing', async () => {
    const { runtime, control } = setup()
    await runtime.invoke('notes.rename', { id: 'n1', title: 'Brief' }, ana)
    await runtime.drainProjections()
    expect(control).toEqual([])
  })
})
