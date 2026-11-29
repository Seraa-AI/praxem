import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import { resourceStore } from './store'

/**
 * A run step, as Seraa has it: one row, read differently by each person.
 * `awaitsMe` depends on who asks, so the row a store returns is nobody's
 * view of it, and must not be what a watcher receives.
 */
const Step = z.object({ id: z.string(), awaiting: z.string(), awaitsMe: z.boolean() })
const rows = new Map<string, { id: string; awaiting: string }>()

function setup(perViewer: boolean) {
  rows.clear()
  rows.set('s1', { id: 's1', awaiting: 'bob' })
  const table = {
    get: async (id: string) => {
      const row = rows.get(id)
      return row ? { ...row, awaitsMe: false } : null
    },
    list: async () => [...rows.values()].map((row) => ({ ...row, awaitsMe: false })),
    create: async (data: { id: string; awaiting: string }) => {
      rows.set(data.id, data)
      return { ...data, awaitsMe: false }
    },
    update: async (id: string, patch: { awaiting: string }) => {
      const row = { id, ...patch }
      rows.set(id, row)
      return { ...row, awaitsMe: false }
    },
    delete: async (id: string) => void rows.delete(id),
  }
  const app = defineApp({
    plugins: [
      definePlugin({
        id: 'runs',
        store: () => () => ({
          steps: resourceStore('step', table, {
            serves: Step,
            collections: () => ['steps:run1'],
            mergeable: () => true,
          }),
        }),
        resources: (resource) => ({
          step: resource({
            schema: Step,
            perViewer,
            resolve: (ids, ctx) =>
              ids.flatMap((id) => {
                const row = rows.get(id)
                return row ? [{ ...row, awaitsMe: row.awaiting === ctx.principal.userId }] : []
              }),
          }),
        }),
        actions: (action) => ({
          handOn: action({
            input: z.object({ to: z.string() }),
            returns: 'step',
            execute: ({ to }, ctx) => ctx.store.steps.update('s1', { awaiting: to }),
          }),
          add: action({
            input: z.object({ id: z.string() }),
            execute: ({ id }, ctx) => ctx.store.steps.create({ id, awaiting: 'bob' }),
          }),
        }),
      }),
    ],
  })
  const backplane = createMemoryBackplane()
  const frames: Array<Record<string, unknown>> = []
  void backplane.subscribe('resource/step/s1', (frame) => void frames.push({ ...frame }))
  void backplane.subscribe('collection/steps:run1', (frame) => void frames.push({ ...frame }))
  const runtime = createRuntime({
    app,
    backplane,
    threads: createMemoryThreadStore(),
    log: silentSink,
  })
  return { runtime, frames }
}

const ana = { orgId: 'acme', userId: 'ana' }

describe('a per-viewer resource', () => {
  it('is announced to watchers, never sent', async () => {
    const { runtime, frames } = setup(true)
    await runtime.invoke('runs.handOn', { to: 'ana' }, { principal: ana })
    await runtime.drainProjections()

    expect(frames).toEqual([{ t: 'resource.invalidated', resource: { type: 'step', id: 's1' } }])
  })

  it('reaches the caller as an invalidation, and its output is not lifted into the cache', async () => {
    const { runtime } = setup(true)
    const result = await runtime.invoke('runs.handOn', { to: 'ana' }, { principal: ana })

    expect(result.changes).toEqual([{ kind: 'invalidated', ref: { type: 'step', id: 's1' } }])
    expect(result.resources).toEqual([])
  })

  it('turns a list entry that would carry it into a list invalidation', async () => {
    const { runtime, frames } = setup(true)
    await runtime.invoke('runs.add', { id: 's2' }, { principal: ana })
    await runtime.drainProjections()

    expect(frames).toEqual([{ t: 'collection.invalidated', collection: 'steps:run1' }])
  })

  it('is read as each caller, so what each reads again is their own', async () => {
    const { runtime } = setup(true)
    await runtime.invoke('runs.handOn', { to: 'ana' }, { principal: ana })

    const asAna = await runtime.resolve('step', ['s1'], { principal: ana })
    const asBob = await runtime.resolve('step', ['s1'], {
      principal: { orgId: 'acme', userId: 'bob' },
    })
    expect(asAna.items).toEqual([{ id: 's1', awaiting: 'ana', awaitsMe: true }])
    expect(asBob.items).toEqual([{ id: 's1', awaiting: 'ana', awaitsMe: false }])
    // The read is what reaches the cache, so it is lifted as usual.
    expect(asAna.resources).toHaveLength(1)
  })

  it('leaves a shared resource as it was: the record itself is sent', async () => {
    const { runtime, frames } = setup(false)
    const result = await runtime.invoke('runs.handOn', { to: 'ana' }, { principal: ana })
    await runtime.drainProjections()

    expect(frames[0]).toMatchObject({ t: 'resource.updated', data: { awaiting: 'ana' } })
    expect(result.resources).toHaveLength(1)
  })
})
