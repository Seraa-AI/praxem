/**
 * Plugins that call each other, the shape of a real app: ledger reads imports,
 * imports reruns ledger, review and ledger read each other. Typed through
 * contracts, nothing collapses to `any`. Checked by `tsc --noEmit`; every
 * negative is a `@ts-expect-error`, which fails the build once it stops erroring.
 */
import { z } from 'zod'
import { actionRef } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { createCaller } from './caller'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'

// Each plugin's contracts: schemas only, so every plugin can import them all.
const Category = z.object({ id: z.string(), name: z.string() })
const ImportRow = z.object({ id: z.string(), rows: z.number() })
const Summary = z.object({ classified: z.number() })

const ledgerContracts = {
  categories: actionRef('ledger.categories', { effect: 'read', output: z.array(Category) }),
  classify: actionRef('ledger.classify', {
    input: z.object({ importId: z.string().optional() }),
    output: Summary,
  }),
}
const importsContracts = {
  list: actionRef('imports.list', { effect: 'read', output: z.array(ImportRow) }),
}
const reviewContracts = {
  list: actionRef('review.list', { effect: 'read', output: z.array(z.string()) }),
}

const ledger = definePlugin({
  id: 'ledger',
  actions: (action) => ({
    categories: action({
      ref: ledgerContracts.categories,
      execute: () => [{ id: 'c1', name: 'Food' }],
    }),
    classify: action({
      ref: ledgerContracts.classify,
      execute: async (input, ctx) => {
        const importId: string | undefined = input.importId
        // Calls into two plugins that call back into this one.
        const imports = await ctx.invoke(importsContracts.list, undefined)
        const queue = await ctx.invoke(reviewContracts.list, undefined)
        return { classified: imports.length + queue.length + (importId ? 1 : 0) }
      },
    }),
  }),
})

const imports = definePlugin({
  id: 'imports',
  actions: (action) => ({
    list: action({ ref: importsContracts.list, execute: () => [] }),
    finish: action({
      input: z.object({ importId: z.string() }),
      execute: async ({ importId }, ctx) => {
        const categories = await ctx.invoke(ledgerContracts.categories, undefined)
        const summary = await ctx.invoke(ledgerContracts.classify, { importId })
        await ctx.schedule(ledgerContracts.classify, { importId })
        return { categories: categories.map((category) => category.name), ...summary }
      },
    }),
  }),
})

const review = definePlugin({
  id: 'review',
  actions: (action) => ({
    list: action({
      ref: reviewContracts.list,
      execute: async (_input, ctx) => {
        const categories = await ctx.invoke(ledgerContracts.categories, undefined)
        return categories.map((category) => category.id)
      },
    }),
  }),
})

const app = defineApp({ plugins: [ledger, imports, review] })

// Nothing degraded: the app, and what a caller sees through it, keep their types.
type IsAny<T> = 0 extends 1 & T ? true : false
export const appIsTyped: IsAny<typeof app> = false

const runtime = createRuntime({
  app,
  backplane: createMemoryBackplane(),
  threads: createMemoryThreadStore(),
})
const caller = createCaller(runtime, { orgId: 'o' })
export const summary: Promise<{ classified: number }> = caller.actions.ledger.classify({})
export const finished: Promise<{ categories: string[]; classified: number }> =
  caller.actions.imports.finish({ importId: 'i1' })

// The contract is the only declaration: the implementation must satisfy it.
definePlugin({
  id: 'ledger',
  actions: (action) => ({
    // @ts-expect-error a category without a name doesn't satisfy the output schema
    categories: action({
      ref: ledgerContracts.categories,
      execute: () => [{ id: 'c1' }],
    }),
  }),
})

definePlugin({
  id: 'ledger',
  actions: (action) => ({
    // @ts-expect-error the contract declares the output; an implementation can't restate it
    categories: action({
      ref: ledgerContracts.categories,
      output: z.array(z.string()),
      execute: () => [],
    }),
  }),
})

definePlugin({
  id: 'imports',
  actions: (action) => ({
    run: action({
      execute: async (_input, ctx) => {
        // @ts-expect-error input is checked against the contract's schema
        await ctx.invoke(ledgerContracts.classify, { importId: 1 })
        return null
      },
    }),
  }),
})

// A contract with no input is called the way an action without one always was:
// with nothing, undefined or `{}`, through ctx.invoke and through a caller.
definePlugin({
  id: 'imports',
  actions: (action) => ({
    rerun: action({
      execute: async (_input, ctx) => {
        await ctx.invoke(importsContracts.list)
        await ctx.invoke(importsContracts.list, undefined)
        await ctx.invoke(importsContracts.list, {})
        // @ts-expect-error there is no input schema for properties to satisfy
        await ctx.invoke(importsContracts.list, { page: 2 })
        return null
      },
    }),
  }),
})
void caller.actions.imports.list({})
void caller.actions.imports.list()
