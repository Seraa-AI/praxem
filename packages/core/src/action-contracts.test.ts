import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { actionRef, defineAction } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import type { AnyPlugin } from './plugin'
import { createRuntime } from './runtime'

const principal = { orgId: 'o', userId: 'u' }
const Category = z.object({ id: z.string(), name: z.string() })

const categories = actionRef('ledger.categories', { effect: 'read', output: z.array(Category) })
const rename = actionRef('ledger.rename', {
  input: z.object({ name: z.string().min(1) }),
  output: z.object({ name: z.string() }),
})

function runtimeFor(...plugins: AnyPlugin[]) {
  return createRuntime({
    app: defineApp({ plugins }),
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    log: silentSink,
  })
}

/** What `ledger.categories` returns; a test swaps it for something the schema refuses. */
let served: unknown = [{ id: 'c1', name: 'Food' }]

const ledger = definePlugin({
  id: 'ledger',
  actions: (action) => ({
    // Typed by the contract; `served` stands in for data the schema checks at runtime.
    categories: action({ ref: categories, execute: () => z.array(Category).parse(served) }),
    rename: action({ ref: rename, execute: ({ name }) => ({ name }) }),
  }),
})

const review = definePlugin({
  id: 'review',
  actions: (action) => ({
    names: action({
      execute: async (_input, ctx) => {
        const list = await ctx.invoke(categories, undefined)
        return list.map((category) => category.name)
      },
    }),
    renameVia: action({
      input: z.object({ name: z.string() }),
      execute: ({ name }, ctx) => ctx.invoke(rename, { name }),
    }),
  }),
})

describe('action contracts', () => {
  it('reach the implementing action from another plugin, through the whole lifecycle', async () => {
    served = [{ id: 'c1', name: 'Food' }]
    const runtime = runtimeFor(ledger, review)
    const { output } = await runtime.invoke('review.names', undefined, { principal })
    expect(output).toEqual(['Food'])
  })

  it("validate input against the contract's schema", async () => {
    const runtime = runtimeFor(ledger, review)
    await expect(
      runtime.invoke('review.renameVia', { name: '' }, { principal }),
    ).rejects.toMatchObject({ code: 'validation_failed' })
  })

  it("validate output against the contract's schema: a read throws, a mutation reports", async () => {
    const warnings: string[] = []
    const runtime = createRuntime({
      app: defineApp({
        plugins: [
          definePlugin({
            id: 'loose',
            actions: (action) => ({
              // Implementations whose value only the runtime can check.
              read: action({
                ref: actionRef('loose.read', {
                  effect: 'read',
                  output: z.object({ name: z.string() }),
                }),
                execute: () => JSON.parse('{"name": 1}'),
              }),
              write: action({
                ref: actionRef('loose.write', { output: z.object({ name: z.string() }) }),
                execute: () => JSON.parse('{"name": 1}'),
              }),
            }),
          }),
        ],
      }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: (record) => void warnings.push(record.event),
    })
    await expect(runtime.invoke('loose.read', undefined, { principal })).rejects.toMatchObject({
      code: 'validation_failed',
    })
    // Already committed: discarding it would hide a write that happened.
    await runtime.invoke('loose.write', undefined, { principal })
    expect(warnings).toContain('output.invalid-after-commit')
  })

  it('answer not_found for a contract no plugin implements', async () => {
    const runtime = runtimeFor(review)
    await expect(runtime.invoke('review.names', undefined, { principal })).rejects.toMatchObject({
      code: 'not_found',
    })
  })

  it('refuse a second declaration of the same action, which could drift from the first', async () => {
    const copy = actionRef('ledger.categories', { effect: 'read', output: z.array(z.string()) })
    const runtime = runtimeFor(
      ledger,
      definePlugin({
        id: 'stray',
        actions: (action) => ({
          read: action({ execute: (_input, ctx) => ctx.invoke(copy, undefined) }),
        }),
      }),
    )
    await expect(runtime.invoke('stray.read', undefined, { principal })).rejects.toThrow(
      /different contract/,
    )
  })

  it('refuse an implementation registered under a key other than its contract names', () => {
    expect(() =>
      definePlugin({
        id: 'ledger',
        actions: (action) => ({ list: action({ ref: categories, execute: () => [] }) }),
      }),
    ).toThrow(/Register it under the key "categories"/)
  })

  it("refuse a second plugin implementing another plugin's contract", () => {
    expect(() =>
      definePlugin({
        id: 'other',
        actions: (action) => ({ categories: action({ ref: categories, execute: () => [] }) }),
      }),
    ).toThrow(/registers the implementation of "ledger.categories" as "other.categories"/)
  })

  it('refuse an implementation that restates what its contract declares', () => {
    // Only reachable from JavaScript; the types forbid it.
    const definition: Record<string, unknown> = {
      ref: categories,
      output: z.array(z.string()),
      execute: () => [],
    }
    expect(() => Reflect.apply(defineAction, undefined, [definition])).toThrow(
      /sets `output`, which its contract declares/,
    )
  })

  it('are refused by guards like any other call: a contract is no permission to run', async () => {
    const guarded = definePlugin({
      id: 'ledger',
      guards: [() => false],
      actions: (action) => ({
        categories: action({ ref: categories, execute: () => [] }),
      }),
    })
    const runtime = runtimeFor(guarded, review)
    await expect(runtime.invoke('review.names', undefined, { principal })).rejects.toMatchObject({
      code: 'forbidden',
    })
  })
})
