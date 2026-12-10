import type { ErrorCode } from '@praxem/protocol'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { createCaller } from './caller'
import { createHttpHandler } from './http'
import { errorResponse } from './index'
import { createLogger } from './logger'
import type { LogRecord } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime, RuntimeError } from './runtime'

const principal = { orgId: 'org_1', userId: 'user_1' }

/** The status each code answers with. Every code, so a new one fails to compile until it is here. */
const STATUS = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  validation_failed: 422,
  conflict: 409,
  aborted: 499,
  action_failed: 500,
  overloaded: 503,
  too_large: 413,
  unavailable: 503,
  internal: 500,
} satisfies Record<ErrorCode, number>

const codes = Object.keys(STATUS).filter((key): key is ErrorCode => key in STATUS)

const Failure = z.object({
  code: z.string().optional(),
  retryAfterMs: z.number().optional(),
  retryable: z.boolean().optional(),
})

function setup() {
  const records: LogRecord[] = []
  const plugin = definePlugin({
    id: 'files',
    actions: (action) => ({
      register: action({
        input: Failure,
        execute: ({ code, retryAfterMs, retryable }) => {
          const known = codes.find((candidate) => candidate === code)
          if (!known) throw new Error('ECONNREFUSED postgres://app:hunter2@db')
          throw new RuntimeError(known, `refused with ${known}`, {
            ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
            ...(retryable === undefined ? {} : { retryable }),
          })
        },
      }),
    }),
  })
  const runtime = createRuntime({
    app: defineApp({ plugins: [plugin] }),
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    log: (record) => records.push(record),
  })
  const handle = createHttpHandler(runtime, { principal: () => principal })

  /** Praxem's own route, which takes whatever body it is sent. */
  const viaHandler = (input: unknown) =>
    handle(
      new Request('http://localhost/api/actions/files.register', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    )

  /** A route the host wrote: the recipe in the docs. */
  const viaHostRoute = async (input: z.input<typeof Failure>) => {
    const caller = createCaller(runtime, principal)
    try {
      return Response.json(await caller.actions.files.register(input), { status: 201 })
    } catch (error) {
      return errorResponse(error, runtime.log)
    }
  }

  return { records, handle, viaHandler, viaHostRoute }
}

async function snapshot(response: Response) {
  return {
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
    contentType: response.headers.get('content-type'),
    body: await response.json(),
  }
}

describe('errorResponse', () => {
  it.each(codes)('answers %s the way the handler does', async (code) => {
    const { viaHandler, viaHostRoute } = setup()
    const host = await snapshot(await viaHostRoute({ code }))

    expect(host).toEqual(await snapshot(await viaHandler({ code })))
    expect(host.status).toBe(STATUS[code])
    expect(host.body).toMatchObject({ error: { code, message: `refused with ${code}` } })
  })

  it('sends Retry-After in whole seconds, like the handler', async () => {
    const { viaHandler, viaHostRoute } = setup()
    const input = { code: 'unavailable', retryable: true, retryAfterMs: 2_500 }
    const host = await snapshot(await viaHostRoute(input))

    expect(host).toEqual(await snapshot(await viaHandler(input)))
    expect(host.retryAfter).toBe('3')
    expect(host.body).toMatchObject({ error: { retryAfterMs: 2_500, retryable: true } })
  })

  it('answers a validation failure the way the handler does', async () => {
    const { viaHandler, viaHostRoute } = setup()
    const input = { code: 404 }
    // @ts-expect-error the wrong type, so validation refuses it
    const host = await snapshot(await viaHostRoute(input))

    expect(host).toEqual(await snapshot(await viaHandler(input)))
    expect(host.status).toBe(422)
  })

  it('hides an unclassified error and logs it', async () => {
    const { records, viaHandler, viaHostRoute } = setup()
    const host = await viaHostRoute({})
    const text = await host.text()

    expect(host.status).toBe((await viaHandler({})).status)
    expect(host.status).toBe(500)
    expect(text).not.toContain('hunter2')
    expect(records.map((record) => record.event)).toContain('invocation.failed')
  })

  it('logs an error that never reached the runtime, without sending its text', async () => {
    const records: LogRecord[] = []
    const response = errorResponse(
      new Error('disk full at /var/secret'),
      createLogger((record) => records.push(record)),
    )

    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain('secret')
    expect(records).toMatchObject([{ level: 'error', event: 'http.unhandled' }])
  })
})

describe("the handler's own refusals", () => {
  it('say whether to retry, as a thrown error does', async () => {
    const { handle } = setup()
    const crossSite = await handle(
      new Request('http://app.test/api/actions/files.register', {
        method: 'POST',
        headers: { origin: 'https://evil.test', host: 'app.test' },
        body: '{}',
      }),
    )
    const unknown = await handle(new Request('http://app.test/api/nowhere', { method: 'POST' }))

    expect(crossSite.status).toBe(403)
    expect(await crossSite.json()).toEqual({
      error: {
        code: 'forbidden',
        message: 'Requests from this origin are not allowed.',
        retryable: false,
      },
    })
    expect(unknown.status).toBe(404)
    expect(await unknown.json()).toEqual({
      error: { code: 'not_found', message: 'No route for /nowhere', retryable: false },
    })
  })
})
