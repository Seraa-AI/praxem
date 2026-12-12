/**
 * `transaction: false` and step keys, as a consumer writes them. Through the
 * package's index, so a dropped export fails here.
 */
import { z } from 'zod'
import { actionRef, defineAction, definePlugin } from './index'
import type { InvokeFromActionOptions } from './index'

const step = defineAction({ input: z.object({ id: z.string() }), execute: () => undefined })

definePlugin({
  id: 'runs',
  actions: (action) => ({
    step,
    turn: action({
      transaction: false,
      input: z.object({ runId: z.string() }),
      execute: async ({ runId }, ctx) => {
        await ctx.invoke(step, { id: runId }, { requestKey: `${runId}:step` })
      },
    }),
    // @ts-expect-error a transaction is the default; only opting out is spelled
    held: action({ transaction: true, execute: () => undefined }),
  }),
})

// A contract's implementation can opt out too: how it runs is not the contract's.
const settle = actionRef('ledger.settle', { input: z.object({ runId: z.string() }) })
definePlugin({
  id: 'ledger',
  actions: (action) => ({
    settle: action({
      ref: settle,
      transaction: false,
      execute: async ({ runId }, ctx) => {
        const options: InvokeFromActionOptions = { requestKey: `${runId}:settle` }
        void options
        void ctx
      },
    }),
  }),
})
