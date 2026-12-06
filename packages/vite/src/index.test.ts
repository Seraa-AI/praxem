import { createPraxem, defineApp, definePlugin, memoryStorage, silentSink } from '@praxem/core'
import { createServer, resolveConfig, type ViteDevServer } from 'vite'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { z } from 'zod'
import { praxem } from './index'

function app() {
  return createPraxem({
    app: defineApp({
      plugins: [
        definePlugin({
          id: 'demo',
          actions: (action) => ({
            ping: action({ effect: 'read', output: z.literal('pong'), execute: () => 'pong' }),
          }),
        }),
      ],
      principal: () => ({ orgId: 'org', userId: 'u' }),
    }),
    storage: memoryStorage(),
    prefix: '/api',
    singleton: false,
    log: silentSink,
  })
}

const servers: ViteDevServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function serve(plugin: ReturnType<typeof praxem>) {
  const server = await createServer({
    configFile: false,
    logLevel: 'silent',
    server: { port: 0, hmr: false },
    plugins: [plugin],
  })
  servers.push(server)
  await server.listen()
  const address = server.httpServer?.address()
  if (!address || typeof address === 'string') throw new Error('The dev server has no port')
  return { server, origin: `http://localhost:${address.port}` }
}

describe('the vite plugin', () => {
  it('serves the routes under mount, and the socket on its path', async () => {
    const runtime = app()
    const { origin } = await serve(praxem({ praxem: runtime, mount: '/api' }))

    const response = await fetch(`${origin}/api/actions/demo.ping`, {
      method: 'POST',
      body: 'null',
    })
    expect(await response.json()).toMatchObject({ data: 'pong' })

    const socket = new WebSocket(`${origin.replace('http', 'ws')}/_ai`)
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve())
      socket.once('error', reject)
    })
    socket.close()
  })

  it('leaves HTTP to the framework when nothing is mounted', async () => {
    const { origin } = await serve(praxem({ praxem: app() }))
    const response = await fetch(`${origin}/api/actions/demo.ping`, {
      method: 'POST',
      body: 'null',
    })
    expect(response.status).toBe(404)
  })

  it('builds the runtime when the server starts, then runs onStart before serving', async () => {
    const order: string[] = []
    const runtime = app()
    await serve(
      praxem({
        praxem: async () => {
          order.push('built')
          return runtime
        },
        mount: '/api',
        onStart: (started) => {
          order.push(started === runtime ? 'started' : 'wrong runtime')
        },
      }),
    )
    expect(order).toEqual(['built', 'started'])
  })

  it('closes the runtime with the dev server', async () => {
    const runtime = app()
    let closed = false
    const close = runtime.close.bind(runtime)
    runtime.close = async () => {
      closed = true
      await close()
    }
    const { server } = await serve(praxem({ praxem: runtime, mount: '/api' }))
    await server.close()
    servers.length = 0
    expect(closed).toBe(true)
  })

  it('does nothing in a build, so building never starts a runtime', async () => {
    let built = false
    const config = await resolveConfig(
      {
        configFile: false,
        logLevel: 'silent',
        plugins: [
          praxem({
            praxem: () => {
              built = true
              return app()
            },
          }),
        ],
      },
      'build',
    )
    expect(config.plugins.some((plugin) => plugin.name === 'praxem')).toBe(false)
    expect(built).toBe(false)
  })
})

describe('a dev server restart', () => {
  // How a restart reaches the plugin: the config loads again, so a new plugin
  // instance starts the next dev server, and only then does Vite close the
  // previous one. A shared singleton key stands in for the config and the
  // server routes evaluating the same module separately.
  function shared(key: string) {
    return createPraxem({
      app: defineApp({ plugins: [], principal: () => ({ orgId: 'org', userId: 'u' }) }),
      storage: memoryStorage(),
      singleton: key,
      log: silentSink,
    })
  }

  it('closes the previous runtime before building the next, so HTTP and sockets share one', async () => {
    const first = shared('restart')
    const { server: previous } = await serve(praxem({ praxem: () => first }))

    let previousRunningWhenBuilt: boolean | undefined
    let next: ReturnType<typeof shared> | undefined
    const { origin } = await serve(
      praxem({
        praxem: () => {
          previousRunningWhenBuilt = first.running
          next = shared('restart')
          return next
        },
      }),
    )
    await previous.close()

    expect(previousRunningWhenBuilt).toBe(false)
    expect(next).not.toBe(first)
    expect(next?.running).toBe(true)
    // What a server route evaluating the module again now gets.
    expect(shared('restart')).toBe(next)

    const socket = new WebSocket(`${origin.replace('http', 'ws')}/_ai`)
    const welcome = await new Promise<unknown>((resolve, reject) => {
      socket.once('open', () => socket.send(JSON.stringify({ t: 'hello', v: 1 })))
      socket.once('message', (data: Buffer) => resolve(JSON.parse(data.toString())))
      socket.once('error', reject)
    })
    expect(welcome).toMatchObject({ t: 'welcome' })
    socket.close()
  })

  it('refuses a restart with a runtime passed directly, saying to pass a function', async () => {
    await serve(praxem({ praxem: () => shared('restart-object') }))
    await expect(serve(praxem({ praxem: shared('restart-object') }))).rejects.toThrow(
      /Pass a function/,
    )
  })
})
