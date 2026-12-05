import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { createPraxem, defineApp, memoryStorage, silentSink } from '@praxem/core'
import type { AllowedOrigins } from '@praxem/core'
import { attachNodeSockets, type NodeWebSocketOptions } from './index'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

async function serve(runtimeOrigins?: AllowedOrigins, options: NodeWebSocketOptions = {}) {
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
    ...(runtimeOrigins === undefined ? {} : { allowedOrigins: runtimeOrigins }),
  })
  const sockets = attachNodeSockets(praxem, { onError: () => {}, ...options })
  sockets.attach(http)
  cleanup.push(async () => {
    sockets.close()
    await praxem.close()
    await new Promise<void>((resolve) => http.close(() => resolve()))
  })
  return { url: `ws://127.0.0.1:${port}/_ai`, self: `http://127.0.0.1:${port}` }
}

/** Whether the handshake succeeds, and the status it was refused with if not. */
function connect(url: string, origin?: string): Promise<'open' | number> {
  const client = new WebSocket(url, origin === undefined ? {} : { origin })
  return new Promise((resolve) => {
    client.once('open', () => {
      client.close()
      resolve('open')
    })
    client.once('unexpected-response', (_request, response) => {
      resolve(response.statusCode ?? 0)
      client.terminate()
    })
    client.once('error', () => {})
  })
}

describe('socket upgrade origin', () => {
  it('refuses a handshake from another site, as a browser would send it with cookies', async () => {
    const { url } = await serve()
    expect(await connect(url, 'https://evil.example')).toBe(403)
  })

  it('accepts its own origin, and clients that send none', async () => {
    const { url, self } = await serve()
    expect(await connect(url, self)).toBe('open')
    expect(await connect(url)).toBe('open')
  })

  it("follows the runtime's allowedOrigins", async () => {
    const { url } = await serve(['https://app.example'])
    expect(await connect(url, 'https://app.example')).toBe('open')
    expect(await connect(url, 'https://evil.example')).toBe(403)
  })

  it("lets the socket's own option override the runtime's", async () => {
    const { url } = await serve(['https://app.example'], { allowedOrigins: '*' })
    expect(await connect(url, 'https://evil.example')).toBe('open')
  })
})
