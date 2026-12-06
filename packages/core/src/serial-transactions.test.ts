import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { RuntimeError, createRuntime } from './runtime'
import { serialTransactions } from './serial-transactions'
import type { TransactionRunner } from './transaction'

const principal = { orgId: 'o', userId: 'u' }

/** A runner that records how many transactions are open at once, like a single-writer database. */
function singleWriter() {
  let open = 0
  let most = 0
  const runner: TransactionRunner = {
    run: async (work) => {
      open++
      most = Math.max(most, open)
      try {
        return await work({ connection: open })
      } finally {
        open--
      }
    },
  }
  return { runner, most: () => most }
}

function setup(transactions: TransactionRunner) {
  const app = defineApp({
    plugins: [
      definePlugin({
        id: 'ledger',
        actions: (action) => ({
          post: action({
            input: z.object({ fail: z.boolean().optional() }),
            execute: async ({ fail }) => {
              await new Promise((resolve) => setTimeout(resolve, 5))
              if (fail) throw new Error('rejected')
              return null
            },
          }),
          outer: action({
            execute: async (_input, ctx) => {
              await ctx.invoke('ledger.post', {})
              return null
            },
          }),
        }),
      }),
    ],
  })
  return createRuntime({
    app,
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    log: silentSink,
    transactions,
  })
}

describe('serialTransactions', () => {
  it('runs transactions one at a time, however many requests arrive together', async () => {
    const database = singleWriter()
    const runtime = setup(serialTransactions(database.runner))
    await Promise.all(
      Array.from({ length: 5 }, () => runtime.invoke('ledger.post', {}, { principal })),
    )
    expect(database.most()).toBe(1)
  })

  it('lets the next transaction run after one fails', async () => {
    const runtime = setup(serialTransactions(singleWriter().runner))
    const failed = runtime.invoke('ledger.post', { fail: true }, { principal })
    const next = runtime.invoke('ledger.post', {}, { principal })
    await expect(failed).rejects.toThrow()
    await expect(next).resolves.toMatchObject({ output: null })
  })

  it('refuses past the queue bound with a retryable overloaded', async () => {
    const runtime = setup(serialTransactions(singleWriter().runner, { maxQueued: 1 }))
    const running = runtime.invoke('ledger.post', {}, { principal })
    const waiting = runtime.invoke('ledger.post', {}, { principal })
    const refused = runtime.invoke('ledger.post', {}, { principal })

    await expect(refused).rejects.toBeInstanceOf(RuntimeError)
    await expect(refused).rejects.toMatchObject({ code: 'overloaded', retryable: true })
    await expect(Promise.all([running, waiting])).resolves.toHaveLength(2)
  })

  it('runs a nested ctx.invoke inside its caller, rather than queueing behind it', async () => {
    const database = singleWriter()
    const runtime = setup(serialTransactions(database.runner))
    await expect(runtime.invoke('ledger.outer', {}, { principal })).resolves.toMatchObject({
      output: null,
    })
  })
})
