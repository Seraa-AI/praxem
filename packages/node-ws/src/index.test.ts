import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { silentSink } from '@praxem/core'
import { createPraxem, defineApp, definePlugin, memoryStorage } from '@praxem/core'
import { z } from 'zod'
import { attachNodeSockets } from './index'

/**
 * Shutdown, which is the part that has no other way to be checked: a leaked
 * upgrade listener or a client left open does not fail anything — it just keeps
 * a server alive and delivering after it was told to stop.
 */
function server(): Promise<{ http: Server; url: string }> {
  const http = createServer()
  return new Promise((resolve) => {
    http.listen(0, () => {
      const { port } = http.address() as AddressInfo
      resolve({ http, url: `ws://127.0.0.1:${port}` })
    })
  })
}

const runtimes: Array<{ close: () => Promise<void> }> = []

/** Opens the session as every client does: `hello`, then wait for `welcome`. */
async function greet(client: WebSocket, token?: string): Promise<void> {
  await new Promise((resolve) => client.once('open', resolve))
  const welcomed = new Promise<void>((resolve) => {
    const listen = (data: Buffer) => {
      if (JSON.parse(data.toString()).t !== 'welcome') return
      client.off('message', listen)
      resolve()
    }
    client.on('message', listen)
  })
  client.send(JSON.stringify({ t: 'hello', v: 1, ...(token ? { token } : {}) }))
  await welcomed
}

function praxem() {
  const instance = createPraxem({
    app: defineApp({ plugins: [] }),
    singleton: false,
    log: silentSink,
    storage: memoryStorage(),
  })
  runtimes.push(instance)
  return instance
}

afterEach(async () => {
  for (const instance of runtimes.splice(0)) await instance.close().catch(() => {})
})

describe('attachNodeSockets shutdown', () => {
  it('closes clients it upgraded, so nothing holds the server open', async () => {
    const { http, url } = await server()
    const sockets = attachNodeSockets(praxem())
    sockets.attach(http)

    const client = new WebSocket(`${url}/_ai`)
    await new Promise((resolve) => client.on('open', resolve))

    const closed = new Promise<void>((resolve) => client.on('close', () => resolve()))
    sockets.close()

    // `WebSocketServer.close()` leaves clients open in noServer mode, so a
    // shutdown that only called it would leave this socket connected — and the
    // process holding it.
    await closed
    expect(client.readyState).toBe(WebSocket.CLOSED)

    // And the server itself can now finish closing, which is the observable
    // consequence: an upgraded socket keeps `close` from ever completing.
    await new Promise<void>((resolve, reject) =>
      http.close((error) => (error ? reject(error) : resolve())),
    )
  })

  it('removes the upgrade listener it added', async () => {
    const { http, url } = await server()
    const sockets = attachNodeSockets(praxem())

    sockets.attach(http)
    expect(http.listenerCount('upgrade')).toBe(1)

    // Attaching twice must not double-handle an upgrade.
    sockets.attach(http)
    expect(http.listenerCount('upgrade')).toBe(1)

    // Removed on close, so a server that outlives this adapter is not left
    // routing upgrades into a WebSocketServer nobody owns any more.
    sockets.close()
    expect(http.listenerCount('upgrade')).toBe(0)
    void url

    await new Promise<void>((resolve, reject) =>
      http.close((error) => (error ? reject(error) : resolve())),
    )
  })
})

describe('attachNodeSockets bounds', () => {
  async function connected(
    options: Parameters<typeof attachNodeSockets>[1] = {},
    { greeted = true } = {},
  ) {
    const { http, url } = await server()
    const sockets = attachNodeSockets(praxem(), options)
    sockets.attach(http)
    const client = new WebSocket(`${url}/_ai`)
    if (greeted) await greet(client)
    else await new Promise((resolve) => client.once('open', resolve))
    const received: unknown[] = []
    client.on('message', (data: Buffer) => received.push(JSON.parse(data.toString())))
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      client.on('close', (code: number, reason: Buffer) =>
        resolve({ code, reason: reason.toString() }),
      ),
    )
    const done = async () => {
      sockets.close()
      await new Promise<void>((resolve) => http.close(() => resolve()))
    }
    return { client, received, closed, done }
  }

  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 2_000
    while (!condition() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2))
  }

  it('answers a malformed frame with bad_request, naming the problem, and stays open', async () => {
    const { client, received, done } = await connected()
    client.send(JSON.stringify({ t: 'topic.join' }))
    await until(() => received.length > 0)

    expect(received).toEqual([
      {
        t: 'error',
        code: 'bad_request',
        message: 'Malformed frame: "topic" must be a non-empty string',
      },
    ])
    expect(client.readyState).toBe(WebSocket.OPEN)
    await done()
  })

  it('closes a connection that sends more than the frame limit', async () => {
    const { client, closed, done } = await connected({ maxFrameBytes: 256 })
    client.send(JSON.stringify({ t: 'topic.leave', topic: 'x'.repeat(1_000) }))

    expect((await closed).code).toBe(1009)
    await done()
  })

  it('drops a client whose unsent backlog passes the ceiling, telling it to come back later', async () => {
    // A ceiling below anything buffered, so the first frame the server sends —
    // `welcome` — finds it passed.
    const { client, closed, received, done } = await connected(
      { maxBufferedBytes: -1 },
      { greeted: false },
    )
    client.send(JSON.stringify({ t: 'hello', v: 1 }))

    const { code, reason } = await closed
    expect(code).toBe(1013)
    expect(reason).toMatch(/unsent/)
    expect(received).toEqual([])
    await done()
  })
})

describe('attachNodeSockets session revalidation', () => {
  /** One shared note, readable by whoever is in `readers`. */
  function app(readers: Set<string>) {
    return createPraxem({
      app: defineApp({
        plugins: [
          definePlugin({
            id: 'notes',
            resources: (resource) => ({
              note: resource({
                schema: z.object({ id: z.string() }),
                resolve: (ids, ctx) =>
                  readers.has(ctx.principal.userId ?? '') ? ids.map((id) => ({ id })) : [],
              }),
            }),
          }),
        ],
      }),
      singleton: false,
      log: silentSink,
      storage: memoryStorage(),
      principal: (request) => ({ orgId: 'o', userId: request.headers.get('x-user') ?? '' }),
    })
  }

  async function connect(
    instance: ReturnType<typeof app>,
    users: string[],
    options: Parameters<typeof attachNodeSockets>[1] = {},
  ) {
    runtimes.push(instance)
    const { http, url } = await server()
    const sockets = attachNodeSockets(instance, options)
    sockets.attach(http)
    const clients = await Promise.all(
      users.map(async (user) => {
        const client = new WebSocket(`${url}/_ai`, { headers: { 'x-user': user } })
        const frames: Array<Record<string, unknown>> = []
        client.on('message', (data: Buffer) => frames.push(JSON.parse(data.toString())))
        const closed = new Promise<number>((resolve) =>
          client.on('close', (code: number) => resolve(code)),
        )
        await greet(client)
        client.send(JSON.stringify({ t: 'topic.join', topic: 'resource/note/n1' }))
        await until(() => frames.some((frame) => frame['t'] === 'topic.ready'))
        // How many the join itself brought — its snapshot, then `topic.ready` —
        // so a test waits for what comes after.
        const joined = frames.length
        return { client, frames, closed, joined }
      }),
    )
    const done = async () => {
      sockets.close()
      await new Promise<void>((resolve) => http.close(() => resolve()))
    }
    return { sockets, clients, done }
  }

  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 2_000
    while (!condition() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2))
  }

  it('ends a session the host no longer accepts, telling the client first', async () => {
    const ended = new Set<string>()
    const { sockets, clients, done } = await connect(app(new Set(['ann'])), ['ann'], {
      validateSession: (principal) => !ended.has(principal.userId ?? ''),
    })
    ended.add('ann')
    await sockets.revalidate()

    const [ann] = clients
    expect(await ann?.closed).toBe(4401)
    expect(ann?.frames.at(-1)).toEqual({
      t: 'error',
      code: 'unauthorized',
      message: 'Session ended',
    })
    await done()
  })

  it('drops a topic the session can no longer see, as the identity the host returns', async () => {
    const readers = new Set(['ann'])
    const { sockets, clients, done } = await connect(app(readers), ['ann'], {
      // Ann's role changed: she is now someone the note is not shared with.
      validateSession: (principal) => ({ ...principal, userId: 'ann-as-guest' }),
    })
    await sockets.revalidate()

    const [ann] = clients
    await until(() => (ann?.frames.length ?? 0) > (ann?.joined ?? 0))
    expect(ann?.frames.at(-1)).toMatchObject({
      t: 'error',
      code: 'forbidden',
      topic: 'resource/note/n1',
    })
    expect(ann?.client.readyState).toBe(WebSocket.OPEN)
    await done()
  })

  it('is reached from any process through runtime.revalidateSessions, for the sockets it names', async () => {
    const readers = new Set(['ann', 'bob'])
    const instance = app(readers)
    const { clients, done } = await connect(instance, ['ann', 'bob'])
    readers.delete('ann')
    readers.delete('bob')

    // Only Ann's sockets are re-checked; Bob's stay subscribed until someone asks.
    await instance.runtime.revalidateSessions({ userId: 'ann' })
    const [ann, bob] = clients
    await until(() => (ann?.frames.length ?? 0) > (ann?.joined ?? 0))
    await new Promise((r) => setTimeout(r, 20))

    expect(ann?.frames.at(-1)).toMatchObject({ t: 'error', code: 'forbidden' })
    expect(bob?.frames.map((frame) => frame['t'])).toEqual([
      'welcome',
      'resource.updated',
      'topic.ready',
    ])
    await done()
  })
})
