import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineAction } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { createMemoryIdempotencyStore } from './idempotency'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import type { TransactionRunner } from './transaction'

const principal = { orgId: 'org_1', userId: 'u1' }

/**
 * The case study's probe: a transaction whose work succeeds and whose commit
 * then fails, rolling everything back. Canonical state and what a retry
 * reports must agree afterwards.
 */
function build() {
  const state = { counter: 0 }
  let executions = 0
  let failNextCommit = false

  const transactions: TransactionRunner = {
    async run(work) {
      const before = state.counter
      try {
        const result = await work(undefined)
        if (failNextCommit) {
          failNextCommit = false
          throw new Error('commit failed')
        }
        return result
      } catch (error) {
        state.counter = before
        throw error
      }
    },
  }

  const counter = definePlugin({
    id: 'counter',
    actions: {
      increment: defineAction({
        output: z.object({ counter: z.number() }),
        execute: () => {
          executions++
          state.counter++
          return { counter: state.counter }
        },
      }),
    },
  })

  const runtime = createRuntime({
    app: defineApp({ plugins: [counter] }),
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    idempotency: createMemoryIdempotencyStore(),
    transactions,
    log: silentSink,
  })
  return {
    runtime,
    state,
    executions: () => executions,
    failNextCommit: () => void (failNextCommit = true),
  }
}

describe('a commit that fails after the work ran', () => {
  it('does not let a retry report success for the rolled-back work', async () => {
    const { runtime, state, executions, failNextCommit } = build()
    const call = () =>
      runtime.invoke('counter.increment', undefined, { principal, requestKey: 'intent-1' })

    failNextCommit()
    await expect(call()).rejects.toMatchObject({ code: 'action_failed' })
    expect(state.counter).toBe(0)

    // The same intent again executes, because nothing of the first attempt stands.
    const retried = await call()
    expect(executions()).toBe(2)
    expect(retried.output).toEqual({ counter: state.counter })
    expect(state.counter).toBe(1)

    // And once it has committed, a repeat replays rather than runs again.
    await expect(call()).resolves.toEqual(retried)
    expect(executions()).toBe(2)
  })
})
