import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { createCaller } from './caller'
import type { Guard } from './guard'
import { createMemoryIdempotencyStore } from './idempotency'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'

const notAgents: Guard = ({ invocation }) => invocation.surface === 'ui'

let created = 0
const app = defineApp({
  plugins: [
    definePlugin({
      id: 'notes',
      actions: (action) => ({
        create: action({
          input: z.object({ title: z.string() }),
          execute: ({ title }, ctx) => {
            created += 1
            return { title, by: ctx.principal.userId ?? '' }
          },
        }),
        archive: action({
          guards: [notAgents],
          input: z.object({ id: z.string() }),
          execute: () => true,
        }),
      }),
    }),
  ],
})

function runtime() {
  created = 0
  return createRuntime({
    app,
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    idempotency: createMemoryIdempotencyStore(),
    log: silentSink,
  })
}

describe('createCaller', () => {
  it('invokes as its principal and returns the output', async () => {
    const notes = createCaller<typeof app>(runtime(), { orgId: 'acme', userId: 'ana' })
    expect(await notes.invoke('notes.create', { title: 'Brief' })).toEqual({
      title: 'Brief',
      by: 'ana',
    })
  })

  it('calls through the nested tree and by id, as a client does', async () => {
    const caller = createCaller<typeof app>(runtime(), { orgId: 'acme', userId: 'ana' })
    expect(await caller.actions.notes.create({ title: 'Brief' })).toEqual({
      title: 'Brief',
      by: 'ana',
    })
    expect(await caller.actions['notes.create']({ title: 'Memo' })).toMatchObject({
      title: 'Memo',
    })
  })

  it('can be returned from an async function without being taken for a promise', async () => {
    // A plugin's node is the risky one: without care, `notes.then` reads as
    // an action, and awaiting the node calls it and never settles.
    const make = async () => createCaller<typeof app>(runtime(), { orgId: 'acme' }).actions.notes
    const notes = await make()
    expect(await notes.archive({ id: 'n1' })).toBe(true)
  })

  it('validates input as any call does', async () => {
    const notes = createCaller<typeof app>(runtime(), { orgId: 'acme' })
    await expect(notes.invoke('notes.create', JSON.parse('{"title": 7}'))).rejects.toMatchObject({
      code: 'validation_failed',
    })
  })

  it('is refused what its surface may not do, and says so ahead of time', async () => {
    const rt = runtime()
    const agent = createCaller<typeof app>(rt, { orgId: 'acme' }, { surface: 'agent' })
    const person = createCaller<typeof app>(rt, { orgId: 'acme' })

    expect(await agent.can('notes.archive')).toBe(false)
    await expect(agent.invoke('notes.archive', { id: 'n1' })).rejects.toMatchObject({
      code: 'forbidden',
    })
    expect(await person.can('notes.archive')).toBe(true)
    expect(await person.invoke('notes.archive', { id: 'n1' })).toBe(true)
  })

  it('runs a retried call once under its request key', async () => {
    const notes = createCaller<typeof app>(runtime(), { orgId: 'acme' })
    await notes.invoke('notes.create', { title: 'Brief' }, { requestKey: 'k1' })
    await notes.invoke('notes.create', { title: 'Brief' }, { requestKey: 'k1' })
    expect(created).toBe(1)
  })
})
