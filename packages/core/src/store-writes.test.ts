import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import { resourceStore } from './store'

const principal = { orgId: 'acme', userId: 'ana' }
const Entry = z.object({ id: z.string(), text: z.string() })
type Entry = z.infer<typeof Entry>

function setup() {
  const entries = new Map<string, Entry>()
  let shape: string[] = []
  const app = defineApp({
    plugins: [
      definePlugin({
        id: 'audit',
        store: () => () => ({
          // Never changes once written: no update, no delete, and no
          // migration adding a version column to say so.
          entries: resourceStore(
            'entry',
            {
              get: async (id: string) => entries.get(id) ?? null,
              list: async () => [...entries.values()],
              create: async ({ text }: { text: string }) => {
                const entry = { id: `e${entries.size + 1}`, text }
                entries.set(entry.id, entry)
                return entry
              },
            },
            { serves: Entry },
          ),
        }),
        actions: (action) => ({
          record: action({
            input: z.object({ text: z.string() }),
            execute: ({ text }, ctx) => ctx.store.entries.create({ text }),
          }),
          inspect: action({
            effect: 'read',
            execute: (_input, ctx) => {
              shape = Object.keys(ctx.store.entries).sort()
              return null
            },
          }),
        }),
      }),
    ],
  })
  const runtime = createRuntime({
    app,
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    log: silentSink,
  })
  return { runtime, shape: () => shape }
}

describe('a store that implements only some writes', () => {
  it('still tracks the writes it has', async () => {
    const { runtime } = setup()
    const { changes } = await runtime.invoke('audit.record', { text: 'signed in' }, { principal })
    expect(changes).toContainEqual(
      expect.objectContaining({ kind: 'updated', ref: { type: 'entry', id: 'e1' } }),
    )
  })

  it('offers an action only those writes, never a stand-in that throws', async () => {
    const { runtime, shape } = setup()
    await runtime.invoke('audit.inspect', undefined, { principal })
    expect(shape()).toEqual(['create', 'get', 'list'])
  })
})
