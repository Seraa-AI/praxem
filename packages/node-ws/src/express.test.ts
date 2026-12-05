import type { Server } from 'node:http'
import { httpTransport } from '@praxem/client'
import { createPraxem, defineApp, definePlugin, memoryStorage, silentSink } from '@praxem/core'
import express from 'express'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { z } from 'zod'
import { praxemExpress } from './express'

function runtime() {
  return createPraxem({
    app: defineApp({
      plugins: [
        definePlugin({
          id: 'notes',
          actions: (action) => ({
            count: action({ effect: 'read', output: z.number(), execute: () => 3 }),
            echo: action({
              input: z.object({ text: z.string() }),
              output: z.string(),
              execute: ({ text }) => text,
            }),
          }),
        }),
      ],
      principal: () => ({ orgId: 'org', userId: 'u' }),
    }),
    storage: memoryStorage(),
    singleton: false,
    log: silentSink,
  })
}

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))),
  )
})

async function listen(app: express.Express): Promise<{ server: Server; origin: string }> {
  const server = await new Promise<Server>((resolve) => {
    const started = app.listen(0, () => resolve(started))
  })
  servers.push(server)
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No port')
  return { server, origin: `http://localhost:${address.port}` }
}

const echo = (origin: string) =>
  fetch(`${origin}/api/actions/notes.echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello' }),
  }).then((response) => response.json())

describe('praxemExpress', () => {
  it('serves the routes under the prefix', async () => {
    const praxem = runtime()
    const api = praxemExpress(praxem)
    const app = express()
    app.use(api.prefix, api.routes)
    const { origin } = await listen(app)

    expect(await echo(origin)).toMatchObject({ data: 'hello' })
  })

  it('reads a body that express.json() already parsed', async () => {
    const api = praxemExpress(runtime())
    const app = express()
    // The common setup, and the one that used to hand Praxem an empty body.
    app.use(express.json())
    app.use(api.prefix, api.routes)
    const { origin } = await listen(app)

    expect(await echo(origin)).toMatchObject({ data: 'hello' })
  })

  it('serves an action with no input after express.json(), as the client calls it', async () => {
    const api = praxemExpress(runtime())
    const app = express()
    // Strict by default: a top-level `null` body is refused before Praxem sees it.
    app.use(express.json())
    app.use(api.prefix, api.routes)
    const { origin } = await listen(app)

    const http = httpTransport(`${origin}/api`)
    expect(await http.call('notes.count', undefined)).toMatchObject({ data: 3 })
    expect(await http.call('notes.echo', { text: 'hi' })).toMatchObject({ data: 'hi' })
  })

  it('takes the socket upgrade, and closes the runtime with the server', async () => {
    const praxem = runtime()
    let closed = false
    const close = praxem.close.bind(praxem)
    praxem.close = async () => {
      closed = true
      await close()
    }
    const api = praxemExpress(praxem)
    const app = express()
    app.use(api.prefix, api.routes)
    const { server, origin } = await listen(app)
    api.attach(server)

    const socket = new WebSocket(`${origin.replace('http', 'ws')}/_ai`)
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve())
      socket.once('error', reject)
    })
    socket.close()

    servers.length = 0
    await new Promise<void>((done) => server.close(() => done()))
    expect(closed).toBe(true)
  })
})
