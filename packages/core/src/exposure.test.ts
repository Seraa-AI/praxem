import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { createCaller } from './caller'
import { createHttpHandler } from './http'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import { createThreadRuntime } from './thread-runtime'

const principal = { orgId: 'org_1', userId: 'u1' }

const registered: string[] = []

const imports = definePlugin({
  id: 'imports',
  actions: (action) => ({
    // Takes a hash the server computed; only server code may vouch for it.
    registerFile: action({
      exposure: 'server',
      input: z.object({ sha256: z.string() }),
      output: z.literal(true),
      execute: ({ sha256 }) => {
        registered.push(sha256)
        return true
      },
    }),
    // A public action that calls it as server code.
    reimport: action({
      input: z.object({ sha256: z.string() }),
      output: z.literal(true),
      execute: async ({ sha256 }, ctx) => {
        await ctx.invoke('imports.registerFile', { sha256 })
        return true
      },
    }),
  }),
})

const app = defineApp({ plugins: [imports] })

function setup() {
  registered.length = 0
  const threads = createMemoryThreadStore()
  const runtime = createRuntime({
    app,
    backplane: createMemoryBackplane(),
    threads,
    log: silentSink,
  })
  const handle = createHttpHandler(runtime, { principal: () => principal })
  const post = (id: string, body: unknown) =>
    handle(
      new Request(`https://app.example/api/actions/${id}`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    )
  return { runtime, threads, handle, post }
}

describe("exposure: 'server'", () => {
  it('answers a call over HTTP exactly as it answers an action that does not exist', async () => {
    const { post } = setup()
    const hidden = await post('imports.registerFile', { sha256: 'abc' })
    const missing = await post('imports.nothing', {})

    expect(hidden.status).toBe(404)
    const body: { error: { message: string } } = await hidden.json()
    const absent: { error: { message: string } } = await missing.json()
    expect(body.error.message).toBe(
      absent.error.message.replace('imports.nothing', 'imports.registerFile'),
    )
    expect(registered).toEqual([])
  })

  it('leaves it out of the manifest a client reads', async () => {
    const { handle } = setup()
    const response = await handle(new Request('https://app.example/api/actions'))
    const { actions }: { actions: Array<{ id: string }> } = await response.json()
    expect(actions.map((action) => action.id)).toEqual(['imports.reimport'])
  })

  it('runs for server code: createCaller, and ctx.invoke inside an action called over HTTP', async () => {
    const { runtime, post } = setup()
    await createCaller<typeof app>(runtime, principal).actions.imports.registerFile({
      sha256: 'direct',
    })
    expect((await post('imports.reimport', { sha256: 'nested' })).status).toBe(200)
    expect(registered).toEqual(['direct', 'nested'])
  })

  it('is never offered to a model as a tool', async () => {
    const { runtime } = setup()
    const tools = await runtime.tools({ principal })
    expect(tools.map((tool) => tool.id)).toEqual(['imports.reimport'])
  })

  it('refuses a thread message whose command part names it', async () => {
    const { runtime, threads } = setup()
    await createThreadRuntime(runtime)
      .send({
        threadId: 'thread_1',
        principal,
        message: {
          parts: [{ type: 'command', action: 'imports.registerFile', input: { sha256: 'x' } }],
        },
      })
      .catch(() => undefined)

    const events = await threads.readFrom('thread_1')
    expect(events.some(({ event }) => event.type === 'message.failed')).toBe(true)
    expect(registered).toEqual([])
  })
})
