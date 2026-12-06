import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineAction } from './action'
import type { LifecycleContext } from './lifecycle'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createPraxem, memoryStorage } from './praxem'
import type { Storage } from './praxem'
import { RuntimeError } from './runtime'

const principal = { orgId: 'org_1', userId: 'u1' }

const notes = definePlugin({
  id: 'notes',
  actions: {
    touch: defineAction({ output: z.literal(true), execute: () => true }),
  },
})

/** Memory storage with a connection step, the shape Redis storage has. */
function connectingStorage(): Storage {
  return { ...memoryStorage(), start: async () => {} }
}

function build(storage: Storage, onStart?: (context: LifecycleContext) => Promise<void>) {
  return createPraxem({
    app: defineApp({ plugins: [notes], ...(onStart ? { onStart } : {}) }),
    singleton: false,
    log: silentSink,
    storage,
  })
}

describe('calls before storage is open', () => {
  it('refuses an action invoked before start, naming onStart rather than a driver error', async () => {
    const praxem = build(connectingStorage())
    const call = praxem.runtime.invoke('notes.touch', undefined, { principal })

    await expect(call).rejects.toBeInstanceOf(RuntimeError)
    await expect(call).rejects.toMatchObject({ code: 'unavailable', retryable: true })
    await expect(call).rejects.toThrow(/onStart/)

    await praxem.start()
    await expect(
      praxem.runtime.invoke('notes.touch', undefined, { principal }),
    ).resolves.toMatchObject({ output: true })
    await praxem.close()
  })

  it('runs boot work in onStart, where storage is already open', async () => {
    let output: unknown
    const praxem = build(connectingStorage(), async ({ runtime }) => {
      output = (await runtime.invoke('notes.touch', undefined, { principal })).output
    })
    await praxem.start()
    expect(output).toBe(true)
    await praxem.close()
  })

  it('answers HTTP during startup with a retryable 503', async () => {
    const praxem = build(connectingStorage())
    const response = await praxem.handler(
      new Request('https://app.example/api/actions/notes.touch', { method: 'POST' }),
    )
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({
      error: { code: 'unavailable', retryable: true },
    })
  })

  it('leaves storage with nothing to connect open from the start', async () => {
    const praxem = build(memoryStorage())
    await expect(
      praxem.runtime.invoke('notes.touch', undefined, { principal }),
    ).resolves.toMatchObject({ output: true })
  })
})
