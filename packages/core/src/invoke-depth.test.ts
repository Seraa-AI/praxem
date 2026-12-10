import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { actionRef } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import type { LogRecord } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import type { RuntimeOptions } from './runtime'

const principal = { orgId: 'o', userId: 'u' }

// Two plugins that call each other, the shape action contracts make normal.
const ping = actionRef('a.ping', { input: z.object({ left: z.number() }), output: z.number() })
const pong = actionRef('b.pong', { input: z.object({ left: z.number() }), output: z.number() })

const a = definePlugin({
  id: 'a',
  actions: (action) => ({
    ping: action({
      ref: ping,
      execute: ({ left }, ctx) => (left === 0 ? 0 : ctx.invoke(pong, { left: left - 1 })),
    }),
  }),
})

const b = definePlugin({
  id: 'b',
  actions: (action) => ({
    pong: action({
      ref: pong,
      execute: ({ left }, ctx) => (left === 0 ? 0 : ctx.invoke(ping, { left: left - 1 })),
    }),
    // Records the chain it was reached through.
    callers: action({ effect: 'read', execute: (_input, ctx) => ctx.trace.callers ?? [] }),
  }),
})

function runtimeWith(options: Partial<RuntimeOptions> = {}) {
  const records: LogRecord[] = []
  const runtime = createRuntime({
    app: defineApp({ plugins: [a, b] }),
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    log: (record) => void records.push(record),
    ...options,
  })
  return { runtime, records }
}

describe('nested invocation depth', () => {
  it('lets ordinary nesting through', async () => {
    const { runtime } = runtimeWith()
    const { output } = await runtime.invoke('a.ping', { left: 10 }, { principal })
    expect(output).toBe(0)
  })

  it('stops a loop at the limit, naming the actions in it', async () => {
    const { runtime } = runtimeWith({ maxInvokeDepth: 6 })
    await expect(
      runtime.invoke('a.ping', { left: Number.MAX_SAFE_INTEGER }, { principal }),
    ).rejects.toThrow(/nested 6 deep, past the limit of 6.*a\.ping → b\.pong → a\.ping/)
  })

  it('allows exactly the limit', async () => {
    // left: 6 means a.ping plus six nested calls: callers are six deep at the last one.
    await expect(
      runtimeWith({ maxInvokeDepth: 7 }).runtime.invoke('a.ping', { left: 6 }, { principal }),
    ).resolves.toMatchObject({ output: 0 })
    await expect(
      runtimeWith({ maxInvokeDepth: 6 }).runtime.invoke('a.ping', { left: 6 }, { principal }),
    ).rejects.toThrow(/past the limit of 6/)
  })

  it('defaults to a limit, so a loop fails rather than exhausting the stack', async () => {
    const { runtime } = runtimeWith()
    await expect(
      runtime.invoke('a.ping', { left: Number.MAX_SAFE_INTEGER }, { principal }),
    ).rejects.toThrow(/past the limit of 32/)
  })

  it('tells an action which actions led to it', async () => {
    const chain = definePlugin({
      id: 'chain',
      actions: (action) => ({
        outer: action({ execute: (_input, ctx) => ctx.invoke('chain.inner', undefined) }),
        inner: action({ execute: (_input, ctx) => ctx.invoke('b.callers', undefined) }),
      }),
    })
    const runtime = createRuntime({
      app: defineApp({ plugins: [b, chain] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: () => {},
    })
    const { output } = await runtime.invoke('chain.outer', undefined, { principal })
    expect(output).toEqual(['chain.outer', 'chain.inner'])
    // A call from outside has no callers.
    const direct = await runtime.invoke('b.callers', undefined, { principal })
    expect(direct.output).toEqual([])
  })
})
