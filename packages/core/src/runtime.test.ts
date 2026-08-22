import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { actionsFor } from './action.js'
import { createRuntime } from './runtime.js'
import { createClient, directTransport } from './client.js'

const action = actionsFor<{ greeting: string }>()

const runtime = createRuntime({
  createContext: () => ({ greeting: 'hello' }),
  actions: {
    greet: action({
      describe: 'Greet a person by name.',
      readonly: true,
      input: z.object({ name: z.string() }),
      handler: ({ input, context }) => `${context.ctx.greeting}, ${input.name}`,
    }),
  },
})

describe('runtime', () => {
  it('validates input and runs the handler with context', async () => {
    await expect(runtime.call('greet', { name: 'Ada' })).resolves.toBe('hello, Ada')
  })

  it('rejects invalid input', async () => {
    await expect(runtime.call('greet', { name: 42 } as never)).rejects.toThrow(/name/)
  })

  it('rejects unknown actions', async () => {
    await expect(runtime.call('nope' as never)).rejects.toThrow(/Unknown action/)
  })

  it('describes its actions for a model', () => {
    expect(runtime.manifest()).toEqual([
      { name: 'greet', describe: 'Greet a person by name.', readonly: true },
    ])
  })

  it('serves POST requests', async () => {
    const response = await runtime.handleRequest(
      new Request('http://localhost/ai', {
        method: 'POST',
        body: JSON.stringify({ action: 'greet', input: { name: 'Grace' } }),
      }),
    )
    expect(await response.json()).toEqual({ result: 'hello, Grace' })
  })
})

describe('client', () => {
  it('calls through a direct transport', async () => {
    const client = createClient<typeof runtime.actions>(directTransport(runtime))
    await expect(client.greet({ name: 'Linus' })).resolves.toBe('hello, Linus')
  })
})
