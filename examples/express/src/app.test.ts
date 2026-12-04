import type { Server } from 'node:http'
import { httpTransport } from '@praxem/client'
import { createNotesPraxem } from '@praxem-examples/notes/server'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { createApi } from './app'

const running: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const stop of running.splice(0)) await stop()
})

async function start() {
  const praxem = createNotesPraxem()
  const { app, api } = createApi(praxem)
  await praxem.startCombined()
  const server = await new Promise<Server>((resolve) => {
    const started = app.listen(0, () => resolve(started))
  })
  api.attach(server)
  running.push(() => new Promise((done) => server.close(() => done())))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No port')
  return `http://localhost:${address.port}`
}

// Through the client's own transport, so the requests are the ones a browser sends.
const call = (origin: string, action: string, input?: unknown) =>
  httpTransport(`${origin}/api`).call(action, input)

describe('the Express example', () => {
  it('serves the notes app under /api, beside its own routes', async () => {
    const origin = await start()
    expect(await call(origin, 'notes.create', { title: 'Buy milk' })).toMatchObject({
      data: { title: 'Buy milk', done: false },
    })
    expect(await call(origin, 'notes.list')).toMatchObject({ data: [{ title: 'Buy milk' }] })
    expect(await (await fetch(`${origin}/health`)).json()).toEqual({ ok: true })
  })

  it('takes the socket upgrade on the same server', async () => {
    const origin = await start()
    const socket = new WebSocket(`${origin.replace('http', 'ws')}/_ai`)
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve())
      socket.once('error', reject)
    })
    socket.close()
  })
})
