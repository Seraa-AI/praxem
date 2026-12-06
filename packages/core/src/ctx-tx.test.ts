import { describe, expect, it } from 'vitest'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import type { TransactionHandle, TransactionRunner } from './transaction'

const principal = { orgId: 'org_1', userId: 'u1' }

/** A runner whose handles can be told apart, so the test can see which one an action got. */
function countingRunner(): TransactionRunner & { opened: TransactionHandle[] } {
  const opened: TransactionHandle[] = []
  return {
    opened,
    run: async (work) => {
      const tx = { transaction: opened.length + 1 }
      opened.push(tx)
      return work(tx)
    },
  }
}

function setup(transactions?: TransactionRunner) {
  const seen: Record<string, TransactionHandle> = {}
  const ledger = definePlugin({
    id: 'ledger',
    store:
      () =>
      ({ tx }) => {
        seen.store = tx
        return {}
      },
    actions: (action) => ({
      post: action({
        execute: async (_input, ctx) => {
          seen.outer = ctx.tx
          await ctx.invoke('ledger.inner', {})
          return null
        },
      }),
      inner: action({
        execute: (_input, ctx) => {
          seen.inner = ctx.tx
          return null
        },
      }),
    }),
  })
  const runtime = createRuntime({
    app: defineApp({ plugins: [ledger] }),
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    log: silentSink,
    ...(transactions ? { transactions } : {}),
  })
  return { runtime, seen }
}

describe('ctx.tx', () => {
  it("is the runner's handle, the same one the store factory receives, shared by a nested call", async () => {
    const runner = countingRunner()
    const { runtime, seen } = setup(runner)
    await runtime.invoke('ledger.post', {}, { principal })

    expect(runner.opened).toHaveLength(1)
    expect(seen.outer).toBe(runner.opened[0])
    expect(seen.store).toBe(runner.opened[0])
    expect(seen.inner).toBe(runner.opened[0])
  })

  it('is undefined when the app has no transaction runner', async () => {
    const { runtime, seen } = setup()
    await runtime.invoke('ledger.post', {}, { principal })
    expect(seen.outer).toBeUndefined()
  })
})
