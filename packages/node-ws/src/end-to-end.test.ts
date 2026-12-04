import { createServer, type Server } from 'node:http'
import { afterEach, expect, it } from 'vitest'
import { websocketTransport, type RealtimeStatus } from '@praxem/client'
import {
  createPraxem,
  defineApp,
  definePlugin,
  memoryStorage,
  silentSink,
  type Principal,
} from '@praxem/core'
import type { ServerFrame } from '@praxem/protocol'
import { z } from 'zod'
import { attachNodeSockets } from './index'

/**
 * The client transport and this adapter together, over a real socket: what a
 * browser on a bearer token goes through. Each half has its own tests; this
 * is the one that would catch them disagreeing.
 */
const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

async function serve() {
  const praxem = createPraxem({
    app: defineApp({
      plugins: [
        definePlugin({
          id: 'notes',
          resources: (resource) => ({
            note: resource({
              schema: z.object({ id: z.string() }),
              resolve: (ids) => ids.map((id) => ({ id })),
            }),
          }),
        }),
      ],
    }),
    singleton: false,
    log: silentSink,
    storage: memoryStorage(),
  })
  // Slow, as a resolver that verifies a token against a database is.
  const sockets = attachNodeSockets(praxem, {
    onError: () => {},
    principal: async (request): Promise<Principal> => {
      await new Promise((resolve) => setTimeout(resolve, 30))
      if (request.headers.get('authorization') !== 'Bearer good') throw new Error('bad token')
      return { orgId: 'o', userId: 'ann' }
    },
  })
  const http: Server = createServer()
  sockets.attach(http)
  await new Promise<void>((resolve) => http.listen(0, resolve))
  const address = http.address()
  if (!address || typeof address === 'string') throw new Error('Not listening on a port')
  cleanup.push(async () => {
    sockets.close()
    await praxem.close()
    await new Promise<void>((resolve) => http.close(() => resolve()))
  })
  return `ws://127.0.0.1:${address.port}/_ai`
}

function client(url: string, token: string) {
  const transport = websocketTransport(url, { token: () => token, retryDelays: [10] })
  cleanup.push(() => transport.close())
  const frames: ServerFrame[] = []
  const statuses: RealtimeStatus[] = []
  transport.onFrame((frame) => frames.push(frame))
  transport.onStatus((status) => statuses.push(status))
  return { transport, frames, statuses }
}

const until = async (condition: () => boolean) => {
  const deadline = Date.now() + 2_000
  while (!condition() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5))
}

it('joins a topic it asked for before the socket was even open, over a bearer token', async () => {
  const { transport, frames, statuses } = client(await serve(), 'good')
  transport.send({ t: 'topic.join', topic: 'resource/note/n1' })
  await until(() => frames.some((frame) => frame.t === 'topic.ready'))

  expect(statuses).toEqual(['connecting', 'open'])
  expect(frames.map((frame) => frame.t)).toEqual(['resource.updated', 'topic.ready'])
})

it('stops as unauthorized on a token the server refuses, without reconnecting', async () => {
  const { transport, statuses } = client(await serve(), 'bad')
  transport.connect()
  await until(() => transport.status === 'unauthorized')
  await new Promise((resolve) => setTimeout(resolve, 100))

  expect(statuses).toEqual(['connecting', 'unauthorized'])
})
