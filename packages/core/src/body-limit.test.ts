import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineAction } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { DEFAULT_MAX_BODY_BYTES, createHttpHandler } from './http'
import type { HttpHandlerOptions } from './http'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'

function handler(options: HttpHandlerOptions = {}) {
  let ran = 0
  const app = defineApp({
    plugins: [
      definePlugin({
        id: 'notes',
        actions: {
          create: defineAction({
            input: z.object({ text: z.string() }),
            output: z.number(),
            execute: ({ text }) => {
              ran++
              return text.length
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

const url = 'https://app.example/api/actions/notes.create'
const bodyOf = (bytes: number) => JSON.stringify({ text: 'x'.repeat(bytes - '{"text":""}'.length) })

/** A body with no Content-Length, delivered in pieces, the way a chunked upload arrives. */
function streamed(text: string): Request {
  const bytes = new TextEncoder().encode(text)
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0; at < bytes.length; at += 64 * 1024) {
        controller.enqueue(bytes.slice(at, at + 64 * 1024))
      }
      controller.close()
    },
  })
  // Node requires `duplex` for a streamed body; the DOM's RequestInit doesn't list it yet.
  const init: RequestInit & { duplex: 'half' } = { method: 'POST', body, duplex: 'half' }
  return new Request(url, init)
}

describe('HTTP body limit', () => {
  it('refuses a body whose Content-Length is over the limit, without running the action', async () => {
    const { handle, ran } = handler({ maxBodyBytes: 100 })
    const response = await handle(new Request(url, { method: 'POST', body: bodyOf(101) }))
    expect(response.status).toBe(413)
    expect(await response.json()).toMatchObject({
      error: { code: 'too_large', retryable: false },
    })
    expect(ran()).toBe(0)
  })

  it('refuses a streamed body with no length once it passes the limit', async () => {
    const { handle, ran } = handler({ maxBodyBytes: 100 * 1024 })
    const response = await handle(streamed(bodyOf(100 * 1024 + 1)))
    expect(response.status).toBe(413)
    expect(ran()).toBe(0)
  })

  it('accepts a body exactly at the limit', async () => {
    const { handle } = handler({ maxBodyBytes: 100 })
    const response = await handle(new Request(url, { method: 'POST', body: bodyOf(100) }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ data: 100 - '{"text":""}'.length })
  })

  it('defaults to the socket frame limit, 1 MiB', async () => {
    const { handle } = handler()
    expect(DEFAULT_MAX_BODY_BYTES).toBe(1024 * 1024)
    const over = await handle(streamed(bodyOf(DEFAULT_MAX_BODY_BYTES + 1)))
    expect(over.status).toBe(413)
    const at = await handle(streamed(bodyOf(DEFAULT_MAX_BODY_BYTES)))
    expect(at.status).toBe(200)
  })
})
