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
