import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineAction } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import type { Principal } from './context'
import { createMemoryIdempotencyStore } from './idempotency'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'

/** An action that records who ran it, behind a request key. */
function setup() {
  const ran: Principal[] = []
  const runtime = createRuntime({
    app: defineApp({
      plugins: [
        definePlugin({
          id: 'notes',
          actions: {
            create: defineAction({
              input: z.object({ title: z.string() }),
              output: z.object({ by: z.string() }),
              execute: (_input, ctx) => {
                ran.push(ctx.principal)
                return { by: `${ctx.principal.orgId}/${ctx.principal.userId ?? ''}` }
              },
            }),
          },
        }),
      ],
    }),
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    idempotency: createMemoryIdempotencyStore(),
    log: silentSink,
  })
  const create = (principal: Principal) =>
    runtime.invoke<{ by: string }>(
      'notes.create',
      { title: 'x' },
      { principal, requestKey: 'same-key' },
    )
  return { ran, create }
}

describe('the identity a request key is claimed under', () => {
  it('keeps principals apart whose parts would join into the same string', async () => {
    const { ran, create } = setup()
    const first = await create({ orgId: 'a:b', userId: 'c' })
    const second = await create({ orgId: 'a', userId: 'b:c' })

    // Each ran its own action and got its own outcome, not the other's.
    expect(ran).toHaveLength(2)
    expect(first.output.by).toBe('a:b/c')
    expect(second.output.by).toBe('a/b:c')
  })

  it('keeps a principal without a user apart from a user named like the placeholder', async () => {
    const { ran, create } = setup()
    await create({ orgId: 'acme' })
    const named = await create({ orgId: 'acme', userId: '-' })
    expect(ran).toHaveLength(2)
    expect(named.output.by).toBe('acme/-')
  })

  it('still replays the outcome to the same principal', async () => {
    const { ran, create } = setup()
    await create({ orgId: 'a:b', userId: 'c' })
    await create({ orgId: 'a:b', userId: 'c' })
    expect(ran).toHaveLength(1)
  })
})
