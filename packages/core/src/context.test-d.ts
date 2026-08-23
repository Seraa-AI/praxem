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
import { composeActionContext, createContextProvider } from './context'
import { definePlugin } from './plugin'
import { resourceStore, type ResourceStore } from './store'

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

const createStore = () => ({ notes: resourceStore('note', notes) })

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
  store: createStore,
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
