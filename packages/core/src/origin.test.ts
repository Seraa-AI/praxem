import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineAction } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { createHttpHandler } from './http'
import type { HttpHandlerOptions } from './http'
import { silentSink } from './logger'
import { originAllowed } from './origin'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'

describe('originAllowed', () => {
  const host = 'app.example'

  it('allows a request with no Origin: not a browser acting for another site', () => {
    expect(originAllowed({ origin: null, host })).toBe(true)
  })

  it('allows the page its own origin, and refuses every other by default', () => {
    expect(originAllowed({ origin: 'https://app.example', host })).toBe(true)
    expect(originAllowed({ origin: 'https://evil.example', host })).toBe(false)
    // Same name on another port is another origin.
    expect(originAllowed({ origin: 'https://app.example:8443', host })).toBe(false)
  })

  it('refuses Origin: null, which names no site to compare', () => {
    expect(originAllowed({ origin: 'null', host })).toBe(false)
  })

  it('allows listed origins, compared after normalizing', () => {
    const allowed = ['https://Admin.Example/']
    expect(originAllowed({ origin: 'https://admin.example', host }, allowed)).toBe(true)
    expect(originAllowed({ origin: 'https://evil.example', host }, allowed)).toBe(false)
  })

  it("takes '*' and a function at their word", () => {
    expect(originAllowed({ origin: 'https://evil.example', host }, '*')).toBe(true)
    expect(
      originAllowed({ origin: 'https://a.example', host }, (o) => o.endsWith('.example')),
    ).toBe(true)
  })
})

describe('HTTP origin check', () => {
  function handler(options: HttpHandlerOptions = {}) {
    let ran = 0
    const app = defineApp({
      plugins: [
        definePlugin({
          id: 'notes',
          actions: {
            create: defineAction({
              output: z.literal(true),
              execute: () => {
                ran++
                return true
              },
            }),
          },
        }),
      ],
    })
    const runtime = createRuntime({
      app,
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })
    return { handle: createHttpHandler(runtime, options), ran: () => ran }
  }

  const post = (origin?: string) =>
    new Request('https://app.example/api/actions/notes.create', {
      method: 'POST',
      headers: origin ? { origin } : {},
    })

  it('refuses an action posted from another site without running it', async () => {
    const { handle, ran } = handler()
    const response = await handle(post('https://evil.example'))
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: { code: 'forbidden' } })
    expect(ran()).toBe(0)
  })

  it('runs actions from its own origin and from clients that send none', async () => {
    const { handle, ran } = handler()
    expect((await handle(post('https://app.example'))).status).toBe(200)
    expect((await handle(post())).status).toBe(200)
    expect(ran()).toBe(2)
  })

  it('runs actions from a listed origin', async () => {
    const { handle } = handler({ allowedOrigins: ['https://admin.example'] })
    expect((await handle(post('https://admin.example'))).status).toBe(200)
  })

  it('still serves the manifest to a cross-site GET, which changes nothing', async () => {
    const { handle } = handler()
    const response = await handle(
      new Request('https://app.example/api/actions', {
        headers: { origin: 'https://evil.example' },
      }),
    )
    expect(response.status).toBe(200)
  })
})
