import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { silentSink } from '@noda/core'
import { createNoda, defineApp, memoryStorage } from '@noda/core'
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

function noda() {
  const instance = createNoda({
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
    const sockets = attachNodeSockets(noda())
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
    const sockets = attachNodeSockets(noda())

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
