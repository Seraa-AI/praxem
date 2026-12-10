import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createPraxem, defineApp, definePlugin, errors } from './index'
import type { LogRecord, Praxem } from './index'

const MAX_BYTES = 1_024

const statements = definePlugin({
  id: 'statements',
  actions: (action) => ({
    register: action({
      exposure: 'server',
      input: z.object({ name: z.string(), size: z.number() }),
      execute: (input, ctx) => ({ ...input, by: ctx.principal.userId }),
    }),
  }),
})

const running: Praxem[] = []
afterEach(async () => {
  await Promise.all(running.splice(0).map((praxem) => praxem.close()))
})

async function setup(deployment: { allowedOrigins?: string[] } = {}) {
  const records: LogRecord[] = []
  const reported: unknown[] = []
  const praxem = createPraxem({
    app: defineApp({ plugins: [statements] }),
    singleton: false,
    log: (record) => records.push(record),
    principal: async (request) => {
      // Reads the body, as a resolver checking a webhook's signature does.
      if (request.headers.has('x-signed-body')) await request.clone().text()
      const userId = request.headers.get('x-user')
      if (!userId) throw errors.unauthorized('Sign in first.')
      return { orgId: 'org_1', userId }
    },
    onError: (error) => reported.push(error),
    ...deployment,
  })
  running.push(praxem)
  await praxem.start()

  let ran = 0
  /** The recipe in the docs, with the bytes counted rather than stored. */
  const upload = praxem.route(
    async (request, caller) => {
      ran++
      const file = (await request.formData()).get('file')
      if (!(file instanceof File)) throw errors.badRequest('Send a "file" field.')
      const record = await caller.actions.statements.register({ name: file.name, size: file.size })
      return Response.json(record, { status: 201 })
    },
    { maxBodyBytes: MAX_BYTES },
  )
  return { praxem, upload, records, reported, ran: () => ran }
}

function form(bytes: number) {
  const body = new FormData()
  body.set('file', new File([new Uint8Array(bytes)], 'statement.pdf'))
  return body
}

/**
 * A multipart body sent chunked, so it declares no length. Streamed from the
 * encoded bytes, as a network body arrives: Node's own FormData stream writes
 * after it is cancelled and throws where no one can catch it.
 */
async function chunked(bytes: number, headers: Record<string, string>) {
  const encoded = new Response(form(bytes))
  const all = new Uint8Array(await encoded.arrayBuffer())
  let offset = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= all.length) return controller.close()
      controller.enqueue(all.slice(offset, offset + 256))
      offset += 256
    },
  })
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    body,
    headers: { ...headers, 'content-type': encoded.headers.get('content-type') ?? '' },
    duplex: 'half',
  }
  return new Request('http://app.test/upload', init)
}

const signedIn = { 'x-user': 'user_1' }

describe('praxem.route', () => {
  it('calls a server-only action as the request principal', async () => {
    const { upload } = await setup()
    const response = await upload(
      new Request('http://app.test/upload', { method: 'POST', headers: signedIn, body: form(10) }),
    )

    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ name: 'statement.pdf', size: 10, by: 'user_1' })
  })

  it('takes the { request } a TanStack Start route passes', async () => {
    const { upload } = await setup()
    const request = new Request('http://app.test/upload', {
      method: 'POST',
      headers: signedIn,
      body: form(10),
    })

    expect((await upload({ request })).status).toBe(201)
  })

  it('resolves the principal before the handler runs', async () => {
    const { upload, ran } = await setup()
    const response = await upload(
      new Request('http://app.test/upload', { method: 'POST', body: form(10) }),
    )

    expect(response.status).toBe(401)
    expect(ran()).toBe(0)
  })

  it('refuses a cross-site write with the body the handler sends', async () => {
    const { praxem, upload, ran } = await setup()
    const headers = { ...signedIn, origin: 'https://evil.test', host: 'app.test' }
    const route = await upload(
      new Request('http://app.test/upload', { method: 'POST', headers, body: form(10) }),
    )
    const handler = await praxem.handler(
      new Request('http://app.test/api/actions/statements.register', {
        method: 'POST',
        headers,
        body: '{}',
      }),
    )

    expect(route.status).toBe(403)
    expect(await route.json()).toEqual(await handler.json())
    expect(ran()).toBe(0)
  })

  it('leaves a cross-site write out of onError, as the handler does', async () => {
    const { upload, reported } = await setup()
    await upload(
      new Request('http://app.test/upload', {
        method: 'POST',
        headers: { ...signedIn, origin: 'https://evil.test', host: 'app.test' },
        body: form(10),
      }),
    )

    expect(reported).toEqual([])
  })

  it('accepts a write from an origin the deployment allows', async () => {
    const { upload } = await setup({ allowedOrigins: ['https://app.example'] })
    const response = await upload(
      new Request('http://api.example/upload', {
        method: 'POST',
        headers: { ...signedIn, origin: 'https://app.example', host: 'api.example' },
        body: form(10),
      }),
    )

    expect(response.status).toBe(201)
  })

  it('lets the principal resolver read the body', async () => {
    const { upload } = await setup()
    const response = await upload(
      new Request('http://app.test/upload', {
        method: 'POST',
        headers: { ...signedIn, 'x-signed-body': '1' },
        body: form(10),
      }),
    )

    expect(response.status).toBe(201)
  })

  it('accepts a same-origin write from a Request with no Host header, as the handler does', async () => {
    const { upload } = await setup()
    const response = await upload(
      new Request('http://app.test/upload', {
        method: 'POST',
        headers: { ...signedIn, origin: 'http://app.test' },
        body: form(10),
      }),
    )

    expect(response.status).toBe(201)
  })

  it('refuses a body that declares too many bytes without running the handler', async () => {
    const { upload, ran } = await setup()
    const response = await upload(
      new Request('http://app.test/upload', {
        method: 'POST',
        headers: { ...signedIn, 'content-length': String(MAX_BYTES + 1) },
        body: 'x',
      }),
    )

    expect(response.status).toBe(413)
    expect(ran()).toBe(0)
  })

  it('reads no limit into a GET, which has no body', async () => {
    const { praxem } = await setup()
    const download = praxem.route(() => new Response('ok'), { maxBodyBytes: 10 })
    const response = await download(
      new Request('http://app.test/download', {
        headers: { ...signedIn, 'content-length': '999' },
      }),
    )

    expect(response.status).toBe(200)
  })

  it('refuses a limit that is not a number, which would turn it off', async () => {
    const { praxem } = await setup()

    expect(() => praxem.route(() => new Response(), { maxBodyBytes: Number(undefined) })).toThrow(
      'maxBodyBytes must be zero or more.',
    )
  })

  it('cuts off a chunked body past the limit while the handler reads it', async () => {
    const { upload, records } = await setup()
    const response = await upload(await chunked(MAX_BYTES * 4, signedIn))

    expect(response.status).toBe(413)
    expect(await response.json()).toMatchObject({ error: { code: 'too_large' } })
    expect(records.map((record) => record.event)).not.toContain('http.unhandled')
  })

  it('says too_large even when the handler turns a failed read into its own error', async () => {
    const { praxem } = await setup()
    const upload = praxem.route(
      async (request) => {
        await request.formData().catch(() => {
          throw errors.badRequest('Send multipart/form-data.')
        })
        return new Response(null, { status: 204 })
      },
      { maxBodyBytes: MAX_BYTES },
    )
    const response = await upload(await chunked(MAX_BYTES * 4, signedIn))

    expect(response.status).toBe(413)
  })

  it('reads a chunked body within the limit', async () => {
    const { upload } = await setup()
    const response = await upload(await chunked(100, signedIn))

    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({ size: 100 })
  })

  it('reports a failure to onError and hides an unclassified one', async () => {
    const { praxem, reported, records } = await setup()
    const broken = praxem.route(() => {
      throw new Error('ECONNREFUSED postgres://app:hunter2@db')
    })
    const response = await broken(
      new Request('http://app.test/upload', { method: 'POST', headers: signedIn }),
    )

    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain('hunter2')
    expect(reported).toHaveLength(1)
    expect(records.map((record) => record.event)).toContain('http.unhandled')
  })
})
