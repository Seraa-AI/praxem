/**
 * Type-level acceptance for context composition. Checked by `tsc --noEmit`
 * during `pnpm typecheck`; vitest ignores it (the name is `.test-d.ts`, not
 * `.test.ts`).
 *
 * Every negative is a `@ts-expect-error`, which falsifies itself: if the
 * facility stops being rejected, the directive becomes unused and the build
 * fails. Deleting `const` from `composeActionContext`, or restoring an inline
 * `context:` property next to `execute`, both turn this file red.
 *
 * The assertions run END TO END — compose, bind through a plugin's action
 * factory, then read `ctx` inside `execute`. A type test on the composed
 * provider alone passes while the action still collapses to `{}`, which is
 * exactly how the original bug survived review.
 */
import { actionsWith } from './action'
import { z } from 'zod'
import { composeActionContext, createContextProvider } from './context'
import { definePlugin } from './plugin'
import { resourceStore, type ResourceStore } from './store'

const NoteSchema = z.object({ id: z.string(), title: z.string() })

interface Note {
  id: string
  title: string
}

const notes: ResourceStore<Note, unknown, { title: string }, Partial<Note>> = {
  get: async () => null,
  list: async () => [],
  create: async (data) => ({ id: '1', title: data.title }),
  update: async (id) => ({ id, title: '' }),
  delete: async () => {},
}

const createStore = () => ({ notes: resourceStore('note', notes, { serves: NoteSchema }) })
/** Needs no services, so it takes none. */
const storeFor = () => createStore

const alpha = createContextProvider(() => ({ alpha: 'a' }))
const beta = createContextProvider(() => ({ beta: 1 }))
const gamma = createContextProvider(() => ({ gamma: true }))
const delta = createContextProvider(() => ({ delta: () => 'd' }))
const epsilon = createContextProvider(() => ({ epsilon: 'never composed' }))

void epsilon

// --- Four providers compose past the old five-overload ceiling -------------

const four = actionsWith(composeActionContext(alpha, beta, gamma, delta))

four({
  execute: (_input, ctx) => {
    const a: string = ctx.alpha
    const b: number = ctx.beta
    const c: boolean = ctx.gamma
    const d: string = ctx.delta()
    // Base context is always present.
    const org: string = ctx.principal.orgId
    // @ts-expect-error epsilon was never composed
    void ctx.epsilon
    return [a, b, c, d, org]
  },
})

// --- Order does not change the composed type -------------------------------

actionsWith(composeActionContext(delta, gamma, beta, alpha))({
  execute: (_input, ctx) => {
    const a: string = ctx.alpha
    const d: string = ctx.delta()
    // @ts-expect-error still absent regardless of order
    void ctx.epsilon
    return [a, d]
  },
})

// --- Six providers: no arity ceiling ---------------------------------------

const zeta = createContextProvider(() => ({ zeta: 'z' }))
const eta = createContextProvider(() => ({ eta: 'e' }))

actionsWith(composeActionContext(alpha, beta, gamma, delta, zeta, eta))({
  execute: (_input, ctx) => {
    const z: string = ctx.zeta
    const e: string = ctx.eta
    const b: number = ctx.beta
    return [z, e, b]
  },
})

// --- Through a plugin: store is base, composed facilities ride on top -------

definePlugin({
  id: 'typed',
  store: storeFor,
  actions: (action) => ({
    // Store with nothing composed.
    plain: action({
      execute: (_input, ctx) => ctx.store.notes.list(),
    }),

    // Store plus a composed bundle.
    composed: action.with(composeActionContext(alpha, beta))({
      execute: (_input, ctx) => {
        const a: string = ctx.alpha
        const b: number = ctx.beta
        void ctx.store.notes.list()
        // @ts-expect-error gamma was not composed into this action
        void ctx.gamma
        return [a, b]
      },
    }),

    // Chained `with` accumulates rather than replacing.
    chained: action.with(alpha).with(beta).with(gamma)({
      execute: (_input, ctx) => {
        const a: string = ctx.alpha
        const b: number = ctx.beta
        const c: boolean = ctx.gamma
        void ctx.store.notes.list()
        // @ts-expect-error delta was not composed into this action
        void ctx.delta
        return [a, b, c]
      },
    }),

    // A sibling action does not inherit another's facilities.
    isolated: action({
      execute: (_input, ctx) => {
        // @ts-expect-error alpha belongs to `composed`, not to this action
        void ctx.alpha
        return ctx.store.notes.list()
      },
    }),
  }),
})

// --- Nested Action invocation carries declared input and output ------------

definePlugin({
  id: 'nested',
  store: storeFor,
  actions: (action) => {
    const read = action({
      input: z.object({ id: z.string() }),
      output: z.object({ title: z.string() }),
      execute: async (input, ctx) => {
        const note = await ctx.store.notes.get(input.id)
        return { title: note?.title ?? '' }
      },
    })

    const parent = action({
      input: z.object({ id: z.string() }),
      output: z.string(),
      execute: async (input, ctx) => {
        const result = await ctx.invoke(read, { id: input.id })
        const title: string = result.title

        // @ts-expect-error nested input must match the child Action schema
        await ctx.invoke(read, { noteId: input.id })

        // @ts-expect-error inferred output does not contain this property
        void result.missing

        return title
      },
    })

    return { read, parent }
  },
})

// --- Scheduling is checked the same way invoking is ------------------------

declare module './jobs' {
  // What this app's driver accepts beyond what Praxem knows about. An app writes
  // this once; every plugin's `ctx.schedule` accepts it from then on.
  interface JobOptions {
    priority?: number
  }
}

definePlugin({
  id: 'scheduling',
  store: storeFor,
  actions: (action) => {
    const later = action({
      input: z.object({ id: z.string() }),
      execute: async (input) => input.id,
    })

    const plan = action({
      input: z.object({ id: z.string() }),
      execute: async (input, ctx) => {
        const jobId: string = await ctx.schedule(later, { id: input.id }, { delayMs: 1000 })

        // The driver's own options, declared by the application above.
        await ctx.schedule(later, { id: input.id }, { priority: 5 })

        // @ts-expect-error scheduled input must match the target Action schema
        await ctx.schedule(later, { noteId: input.id })

        // @ts-expect-error an option no driver declared is a typo, not a hint
        await ctx.schedule(later, { id: input.id }, { pryority: 5 })

        return jobId
      },
    })

    return { later, plan }
  },
})
