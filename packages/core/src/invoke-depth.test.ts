import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { actionRef } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import type { LogRecord } from './logger'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import type { AnyPlugin } from './plugin'
import { createPraxem } from './praxem'
import { defineResource } from './resource'
import { DEFAULT_MAX_INVOKE_DEPTH } from './index'
import { createRuntime } from './runtime'

const principal = { orgId: 'o', userId: 'u' }

// Two plugins that call each other, the shape action contracts make normal.
// Each call counts `left` down; at zero the chain ends.
const ping = actionRef('a.ping', { input: z.object({ left: z.number() }), output: z.number() })
const pong = actionRef('b.pong', { input: z.object({ left: z.number() }), output: z.number() })

/** Never reaches zero: only the limit stops it. */
const endless = { left: Number.MAX_SAFE_INTEGER }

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
    // Returns the chain it was reached through.
    callers: action({ effect: 'read', execute: (_input, ctx) => ctx.trace.callers ?? [] }),
  }),
})

function runtimeWith(options: { maxInvokeDepth?: number; plugins?: AnyPlugin[] } = {}) {
  const logged: LogRecord[] = []
  const runtime = createRuntime({
    app: defineApp({ plugins: options.plugins ?? [a, b] }),
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    log: (record) => void logged.push(record),
    ...(options.maxInvokeDepth === undefined ? {} : { maxInvokeDepth: options.maxInvokeDepth }),
  })
  /** The operator's record of each refusal. */
  const refusals = () => logged.filter((record) => record.event === 'invoke.depth-exceeded')
  return { runtime, refusals }
}

describe('nested invocation depth', () => {
  it('lets ordinary nesting through', async () => {
    const { output } = await runtimeWith().runtime.invoke('a.ping', { left: 10 }, { principal })
    expect(output).toBe(0)
  })

  it('stops a loop at the limit: the chain to the log, a short refusal to the caller', async () => {
    const { runtime, refusals } = runtimeWith({ maxInvokeDepth: 6 })
    const refusal = runtime.invoke('a.ping', endless, { principal })

    // Not the chain, which can name server-only actions, and not worth retrying.
    await expect(refusal).rejects.toMatchObject({
      code: 'internal',
      message:
        'Calls nested past the limit of 6. The server log has the chain (invoke.depth-exceeded).',
      retryable: false,
    })
    // Logged once, where the limit was hit, not once per frame it unwinds through.
    expect(refusals()).toHaveLength(1)
    expect(refusals()[0]).toMatchObject({
      level: 'error',
      message: expect.stringMatching(/nested 7 deep, past the limit of 6.*raise maxInvokeDepth/),
      fields: {
        callers: ['a.ping', 'b.pong', 'a.ping', 'b.pong', 'a.ping', 'b.pong', 'a.ping', 'b.pong'],
      },
    })
  })

  it('allows exactly the limit: maxInvokeDepth is how many calls may nest', async () => {
    // `left: 6` is a.ping and six nested calls.
    await expect(
      runtimeWith({ maxInvokeDepth: 6 }).runtime.invoke('a.ping', { left: 6 }, { principal }),
    ).resolves.toMatchObject({ output: 0 })
    const { runtime, refusals } = runtimeWith({ maxInvokeDepth: 5 })
    await expect(runtime.invoke('a.ping', { left: 6 }, { principal })).rejects.toThrow(
      'past the limit of 5.',
    )
    expect(refusals()[0]?.message).toMatch(/nested 6 deep/)
  })

  it('refuses every nested call at 0, and one past the first at 1', async () => {
    await expect(
      runtimeWith({ maxInvokeDepth: 0 }).runtime.invoke('a.ping', { left: 1 }, { principal }),
    ).rejects.toThrow('past the limit of 0.')
    await expect(
      runtimeWith({ maxInvokeDepth: 1 }).runtime.invoke('a.ping', { left: 1 }, { principal }),
    ).resolves.toMatchObject({ output: 0 })
    await expect(
      runtimeWith({ maxInvokeDepth: 1 }).runtime.invoke('a.ping', { left: 2 }, { principal }),
    ).rejects.toThrow('past the limit of 1.')
  })

  it('defaults to a limit, so a loop fails rather than running out of memory', async () => {
    await expect(runtimeWith().runtime.invoke('a.ping', endless, { principal })).rejects.toThrow(
      `past the limit of ${DEFAULT_MAX_INVOKE_DEPTH}.`,
    )
  })

  it('refuses a limit that could not stop anything', () => {
    // NaN compares false to every depth, so it would switch the limit off.
    for (const maxInvokeDepth of [Number.NaN, -1]) {
      expect(() => runtimeWith({ maxInvokeDepth })).toThrow(/maxInvokeDepth must be zero or more/)
    }
  })

  it('takes the limit from createPraxem', async () => {
    const praxem = createPraxem({
      app: defineApp({ plugins: [a, b] }),
      maxInvokeDepth: 3,
      singleton: false,
      log: silentSink,
    })
    await expect(praxem.runtime.invoke('a.ping', endless, { principal })).rejects.toThrow(
      'past the limit of 3.',
    )
  })

  it('tells an action what led to it', async () => {
    const chain = definePlugin({
      id: 'chain',
      resources: {
        // A resource's read can invoke an action too, and counts as a caller.
        thing: defineResource({
          schema: z.object({ id: z.string() }),
          list: async (_input, ctx) => ({
            items: [{ id: (await ctx.invoke('chain.inner', undefined)).join(',') }],
          }),
        }),
      },
      actions: (action) => ({
        outer: action({ execute: (_input, ctx) => ctx.invoke('chain.inner', undefined) }),
        inner: action({
          execute: async (_input, ctx) => z.array(z.string()).parse(await ctx.invoke('b.callers')),
        }),
      }),
    })
    const { runtime } = runtimeWith({ plugins: [b, chain] })

    const { output } = await runtime.invoke('chain.outer', undefined, { principal })
    expect(output).toEqual(['chain.outer', 'chain.inner'])

    const { items } = await runtime.list('thing', {}, { principal })
    expect(items).toEqual([{ id: 'resource:thing,chain.inner' }])

    // A call from outside has no callers.
    const direct = await runtime.invoke('b.callers', undefined, { principal })
    expect(direct.output).toEqual([])
  })
})
