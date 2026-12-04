import 'reflect-metadata'
import type { INestApplication } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { httpTransport } from '@praxem/client'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { AppModule } from './app.module'

const apps: INestApplication[] = []
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()))
})

async function start() {
  const app = await NestFactory.create(AppModule, { logger: false })
  apps.push(app)
  await app.listen(0)
  const address = app.getHttpServer().address()
  if (!address || typeof address === 'string') throw new Error('No port')
  return `http://localhost:${address.port}`
}

describe('the Nest example', () => {
  it("serves the notes app under /api, behind Nest's JSON body parser", async () => {
    const origin = await start()
    const http = httpTransport(`${origin}/api`)
    await http.call('notes.create', { title: 'Buy milk' })
    // No input: the call that a strict body parser used to refuse.
    expect(await http.call('notes.list', undefined)).toMatchObject({
      data: [{ title: 'Buy milk', done: false }],
    })
  })

  it('lets your own controllers call the same runtime', async () => {
    const origin = await start()
    await httpTransport(`${origin}/api`).call('notes.create', { title: 'One' })
    expect(await (await fetch(`${origin}/stats`)).json()).toEqual({ total: 1, open: 1 })
  })

  it("takes the socket upgrade on Nest's server", async () => {
    const origin = await start()
    const socket = new WebSocket(`${origin.replace('http', 'ws')}/_ai`)
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve())
      socket.once('error', reject)
    })
    socket.close()
  })
})
