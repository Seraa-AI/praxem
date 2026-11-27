import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { createHttpHandler } from './http'
import type { LogRecord } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime, errors, RuntimeError, toWireError } from './runtime'
import { createThreadRuntime } from './thread-runtime'

/** What a driver puts in an error message, and what must never reach a client. */
const SECRET = 'postgres://app:hunter2@10.0.0.7:5432/prod'

const principal = { orgId: 'org_1', userId: 'user_1' }

function setup() {
  const records: LogRecord[] = []
  const plugin = definePlugin({
    id: 'notes',
    actions: (action) => ({
      crash: action({
        input: z.object({}),
        execute: () => {
          throw new Error(`connect ECONNREFUSED ${SECRET}`)
        },
      }),
      missing: action({
        input: z.object({}),
        execute: () => {
          throw errors.notFound('No note with that id.')
        },
      }),
    }),
  })
  const threads = createMemoryThreadStore()
  const runtime = createRuntime({
    app: defineApp({ plugins: [plugin] }),
    backplane: createMemoryBackplane(),
    threads,
    log: (record) => records.push(record),
  })
  const handle = createHttpHandler(runtime, { principal: () => principal })
  const post = (action: string) =>
    handle(new Request(`http://localhost/api/actions/${action}`, { method: 'POST', body: '{}' }))
  return { runtime, threads, records, post }
}

describe('public errors', () => {
  it('sends an unclassified exception as action_failed, without its text', async () => {
    const { post } = setup()
    const response = await post('notes.crash')
    const text = await response.text()

    expect(text).not.toContain('hunter2')
    expect(text).not.toContain('ECONNREFUSED')
    expect(JSON.parse(text)).toMatchObject({
      error: { code: 'action_failed', message: '"notes.crash" failed.' },
    })
  })

  it('logs what it concealed, once, with the invocation', async () => {
    const { post, records } = setup()
    await post('notes.crash')

    const failures = records.filter((record) => record.event === 'invocation.failed')
    expect(failures).toHaveLength(1)
    expect(failures[0]?.level).toBe('error')
    expect(failures[0]?.fields).toMatchObject({ actionId: 'notes.crash' })
    expect(String(failures[0]?.error)).toContain('hunter2')
  })

  it('keeps the message of an error the plugin chose to show', async () => {
    const { post, records } = setup()
    const response = await post('notes.missing')

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'not_found', message: 'No note with that id.' },
    })
    // Nothing was concealed, so there is nothing to log as a failure.
    expect(records.some((record) => record.event === 'invocation.failed')).toBe(false)
  })

  it('leaves the original on the error for a server-side caller', async () => {
    const { runtime } = setup()
    const failure: unknown = await runtime.invoke('notes.crash', {}, { principal }).then(
      () => undefined,
      (error: unknown) => error,
    )

    if (!(failure instanceof RuntimeError)) throw new Error('expected a RuntimeError')
    expect(String(failure.cause)).toContain('hunter2')
  })

  it('broadcasts a failed thread turn without the exception text', async () => {
    const { runtime, threads } = setup()
    const threadRuntime = createThreadRuntime(runtime)

    await threadRuntime
      .send({
        threadId: 'thread_1',
        principal,
        message: { parts: [{ type: 'command', action: 'notes.crash', input: {} }] },
      })
      .catch(() => undefined)

    const events = await threads.readFrom('thread_1')
    const failed = events.find(({ event }) => event.type === 'message.failed')
    expect(failed).toBeDefined()
    expect(JSON.stringify(failed)).not.toContain('hunter2')
  })

  it('reports anything unclassified as internal, with nothing of its text', () => {
    expect(toWireError(new Error(SECRET))).toEqual({ code: 'internal', message: 'Internal error' })
    expect(toWireError('a thrown string')).toEqual({ code: 'internal', message: 'Internal error' })
  })
})
