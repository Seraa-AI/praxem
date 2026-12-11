import 'reflect-metadata'
import { Module, type DynamicModule, type INestApplication } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { httpTransport } from '@praxem/client'
import {
  createPraxem,
  defineApp,
  definePlugin,
  memoryStorage,
  silentSink,
  type Praxem,
} from '@praxem/core'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { z } from 'zod'
import { PRAXEM, PraxemModule } from './index'

function runtime(count = 3) {
  return createPraxem({
    app: defineApp({
      plugins: [
        definePlugin({
          id: 'notes',
          actions: (action) => ({
            count: action({ effect: 'read', output: z.number(), execute: () => count }),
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

const apps: INestApplication[] = []
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()))
})

async function boot(praxem: Praxem | (() => Promise<Praxem>) | DynamicModule) {
  const root = 'module' in praxem ? praxem : PraxemModule.forRoot({ praxem })
  const app = await NestFactory.create(root, { logger: false })
  apps.push(app)
  await app.listen(0)
  const address = app.getHttpServer().address()
  if (!address || typeof address === 'string') throw new Error('No port')
  return { app, origin: `http://localhost:${address.port}` }
}

describe('PraxemModule', () => {
  it("serves the routes from Nest's server, behind Nest's JSON body parser", async () => {
    const { origin } = await boot(runtime())
    const response = await fetch(`${origin}/api/actions/notes.echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    })
    expect(await response.json()).toMatchObject({ data: 'hello' })
  })

  it("serves an action with no input behind Nest's parser, as the client calls it", async () => {
    const { origin } = await boot(runtime())
    const http = httpTransport(`${origin}/api`)
    expect(await http.call('notes.count', undefined)).toMatchObject({ data: 3 })
  })

  it("leaves every other path to Nest's own routing", async () => {
    const { origin } = await boot(runtime())
    const response = await fetch(`${origin}/elsewhere`)
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ statusCode: 404 })
  })

  it("takes the socket upgrade on Nest's HTTP server", async () => {
    const { origin } = await boot(runtime())
    const socket = new WebSocket(`${origin.replace('http', 'ws')}/_ai`)
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve())
      socket.once('error', reject)
    })
    socket.close()
  })

  it('builds the runtime from a factory, and lets providers inject it', async () => {
    const praxem = runtime()
    const { app } = await boot(async () => praxem)
    expect(app.get(PRAXEM)).toBe(praxem)
  })

  it("builds the runtime from the application's own providers", async () => {
    const COUNT = Symbol('count')
    @Module({ providers: [{ provide: COUNT, useValue: 7 }], exports: [COUNT] })
    class CountModule {}

    const { origin } = await boot(
      PraxemModule.forRootAsync({
        imports: [CountModule],
        inject: [COUNT],
        useFactory: (count: number) => runtime(count),
      }),
    )
    const http = httpTransport(`${origin}/api`)
    expect(await http.call('notes.count', undefined)).toMatchObject({ data: 7 })
  })

  it('closes the runtime when the application closes', async () => {
    const praxem = runtime()
    let closed = false
    const close = praxem.close.bind(praxem)
    praxem.close = async () => {
      closed = true
      await close()
    }
    const { app } = await boot(praxem)
    apps.length = 0
    await app.close()
    expect(closed).toBe(true)
  })
})
