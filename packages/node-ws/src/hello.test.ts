import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { createPraxem, defineApp, memoryStorage, silentSink, type Principal } from '@praxem/core'
import { SOCKET_CLOSE } from '@praxem/protocol'
import { attachNodeSockets, type NodeWebSocketOptions } from './index'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

async function serve(options: NodeWebSocketOptions = {}) {
  const http: Server = createServer()
  await new Promise<void>((resolve) => http.listen(0, resolve))
  const address = http.address()
  if (!address || typeof address === 'string') throw new Error('Not listening on a port')
  const { port }: AddressInfo = address
  const praxem = createPraxem({
    app: defineApp({ plugins: [] }),
    singleton: false,
    log: silentSink,
    storage: memoryStorage(),
  })
  const sockets = attachNodeSockets(praxem, { onError: () => {}, ...options })
  sockets.attach(http)
  cleanup.push(async () => {
    sockets.close()
    await praxem.close()
    await new Promise<void>((resolve) => http.close(() => resolve()))
  })
  return `ws://127.0.0.1:${port}/_ai`
}

/** A raw client that records every frame and how the socket closed. */
async function open(url: string, headers: Record<string, string> = {}) {
  const client = new WebSocket(url, { headers })
  const frames: Array<Record<string, unknown>> = []
  client.on('message', (data: Buffer) => frames.push(JSON.parse(data.toString())))
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    client.on('close', (code: number, reason: Buffer) =>
      resolve({ code, reason: reason.toString() }),
    ),
  )
  await new Promise((resolve) => client.once('open', resolve))
  const send = (frame: object) => client.send(JSON.stringify(frame))
  return { client, frames, closed, send }
}

const until = async (condition: () => boolean) => {
  const deadline = Date.now() + 2_000
  while (!condition() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2))
}

const slowly = (principal: Principal) => async () => {
  await new Promise((resolve) => setTimeout(resolve, 50))
  return principal
}

describe('hello', () => {
  it('answers frames sent while the principal is still resolving, in order, after welcome', async () => {
    const url = await serve({ principal: slowly({ orgId: 'o' }) })
    const { frames, send } = await open(url)
    send({ t: 'hello', v: 1 })
    // Sent without waiting: the resolver takes 50ms, and these must not be lost.
    send({ t: 'topic.join' })
    send({ t: 'topic.leave' })
    await until(() => frames.length >= 3)

    expect(frames.map((frame) => frame['t'])).toEqual(['welcome', 'error', 'error'])
    expect(frames[1]?.['message']).toContain('"topic"')
  })

  it('hands the token to the resolver as the Authorization header', async () => {
    const seen: Array<string | null> = []
    const url = await serve({
      principal: (request) => {
        seen.push(request.headers.get('authorization'))
        return { orgId: 'o' }
      },
    })
    const { frames, send } = await open(url)
    send({ t: 'hello', v: 1, token: 'jwt.abc' })
    await until(() => frames.length > 0)

    expect(frames[0]).toEqual({ t: 'welcome', v: 1 })
    expect(seen).toEqual(['Bearer jwt.abc'])
  })

  it('prefers the token to an Authorization header the upgrade carried', async () => {
    const seen: Array<string | null> = []
    const url = await serve({
      principal: (request) => {
        seen.push(request.headers.get('authorization'))
        return { orgId: 'o' }
      },
    })
    const { frames, send } = await open(url, { authorization: 'Bearer stale' })
    send({ t: 'hello', v: 1, token: 'fresh' })
    await until(() => frames.length > 0)
    expect(seen).toEqual(['Bearer fresh'])
  })

  it('closes a socket whose first frame is not hello, as incompatible', async () => {
    const url = await serve()
    const { frames, closed, send } = await open(url)
    send({ t: 'topic.join', topic: 'resource/note/n1' })

    expect((await closed).code).toBe(SOCKET_CLOSE.incompatible)
    expect(frames).toEqual([
      { t: 'error', code: 'bad_request', message: 'Expected hello as the first frame' },
    ])
  })

  it('closes a client speaking a version it does not, naming the versions it does', async () => {
    const url = await serve()
    const { closed, send } = await open(url)
    send({ t: 'hello', v: 2 })
    expect(await closed).toEqual({ code: SOCKET_CLOSE.incompatible, reason: 'Supports 1-1' })
  })

  it('closes as unauthorized when no principal can be resolved', async () => {
    const url = await serve({
      principal: () => {
        throw new Error('expired token')
      },
    })
    const { frames, closed, send } = await open(url)
    send({ t: 'hello', v: 1, token: 'expired' })

    expect((await closed).code).toBe(SOCKET_CLOSE.unauthorized)
    expect(frames).toEqual([{ t: 'error', code: 'unauthorized', message: 'Rejected' }])
  })

  it('closes a socket that never says hello', async () => {
    const url = await serve({ helloTimeoutMs: 30 })
    const { closed } = await open(url)
    expect((await closed).code).toBe(SOCKET_CLOSE.incompatible)
  })

  it('refuses a second hello and keeps the session it has', async () => {
    const url = await serve()
    const { client, frames, send } = await open(url)
    send({ t: 'hello', v: 1 })
    await until(() => frames.length > 0)
    send({ t: 'hello', v: 1, token: 'someone-else' })
    await until(() => frames.length > 1)

    expect(frames[1]).toEqual({
      t: 'error',
      code: 'bad_request',
      message: 'hello was already accepted',
    })
    expect(client.readyState).toBe(WebSocket.OPEN)
  })
})
