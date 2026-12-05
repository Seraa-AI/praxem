import { createPraxem, defineApp, definePlugin, memoryStorage, silentSink } from '@praxem/core'
import { serve, type Server } from 'srvx'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { z } from 'zod'
import { praxemSockets, praxemStart } from './index'

function runtime() {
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
    singleton: false,
    log: silentSink,
  })
}

const open: Array<{ server: Server; close: () => Promise<void> }> = []
afterEach(async () => {
  for (const { server, close } of open.splice(0)) {
    await server.close(true)
    await close()
  }
})

async function serveEntry(entry: Parameters<typeof serve>[0], close: () => Promise<void>) {
  const server = serve({ ...entry, port: 0, hostname: '127.0.0.1', silent: true })
  open.push({ server, close })
  await server.ready()
  const url = server.url
  if (!url) throw new Error('srvx did not report a URL')
  return url.replace(/\/$/, '')
}

const connects = (url: string) =>
  new Promise<boolean>((resolve) => {
    const socket = new WebSocket(`${url.replace('http', 'ws')}/_ai`)
    socket.once('open', () => {
      socket.close()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })

describe('praxemStart', () => {
  it('serves the socket from the same srvx server as the app, as `srvx serve` builds it', async () => {
    const praxem = runtime()
    // The shape of a Start server entry: a fetch handler, here Praxem's own.
    const entry = await praxemStart(praxem, { fetch: praxem.handler }, { signals: [] })
    // `srvx serve` spreads the entry's default export into its options.
    const url = await serveEntry(entry, () => praxem.close())

    const response = await fetch(`${url}/api/actions/demo.ping`, { method: 'POST', body: 'null' })
    expect(await response.json()).toMatchObject({ data: 'pong' })
    expect(await connects(url)).toBe(true)
  })

  it('keeps plugins the entry already had', async () => {
    const praxem = runtime()
    const seen: string[] = []
    const entry = await praxemStart(
      praxem,
      { fetch: praxem.handler, plugins: [() => void seen.push('theirs')] },
      { signals: [] },
    )
    await serveEntry(entry, () => praxem.close())
    expect(seen).toEqual(['theirs'])
    expect(entry.plugins).toHaveLength(2)
  })

  it('opens the runtime, as praxem.mount does', async () => {
    const praxem = runtime()
    await praxemStart(praxem, { fetch: praxem.handler }, { signals: [] })
    expect(praxem.role).toBe('combined')
    await praxem.close()
  })
})

describe('without the plugin', () => {
  it('a Start-style entry serves HTTP and no socket, which is the gap this closes', async () => {
    const praxem = runtime()
    await praxem.mount({ fetch: praxem.handler }, { signals: [] })
    const url = await serveEntry({ fetch: praxem.handler }, () => praxem.close())
    expect(await connects(url)).toBe(false)
  })

  it('and the plugin alone closes it', async () => {
    const praxem = runtime()
    await praxem.mount({ fetch: praxem.handler }, { signals: [] })
    const url = await serveEntry({ fetch: praxem.handler, plugins: [praxemSockets(praxem)] }, () =>
      praxem.close(),
    )
    expect(await connects(url)).toBe(true)
  })
})
