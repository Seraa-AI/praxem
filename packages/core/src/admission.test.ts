import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { ServerFrame } from '@praxem/protocol'
import { defineAction } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { createHttpHandler } from './http'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import { createSession } from './session'
import { createThreadRuntime } from './thread-runtime'

const principal = { orgId: 'org_1', userId: 'u1' }

/** An action held open until the test releases it, and one that fails. */
function build() {
  let release = () => {}
  let gate = new Promise<void>((resolve) => (release = resolve))
  const reopen = () => {
    gate = new Promise<void>((resolve) => (release = resolve))
  }
  const app = defineApp({
    plugins: [
      definePlugin({
        id: 'work',
        resources: (resource) => ({
          slow: resource({
            schema: z.object({ id: z.string() }),
            resolve: async (ids) => {
              await gate
              return ids.map((id) => ({ id }))
            },
          }),
        }),
        actions: {
          slow: defineAction({
            output: z.literal(true),
            execute: async () => {
              await gate
              return true
            },
          }),
          fails: defineAction({
            execute: () => {
              throw new Error('boom')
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
  return { runtime, release: () => release(), reopen }
}

const post = (action: string) =>
  new Request(`http://test/api/actions/${action}`, { method: 'POST', body: 'null' })

describe('HTTP admission', () => {
  it('refuses past its ceiling at once, with a retryable 503 and Retry-After', async () => {
    const { runtime, release } = build()
    const handle = createHttpHandler(runtime, { principal: () => principal, maxInFlight: 2 })

    const held = [handle(post('work.slow')), handle(post('work.slow'))]
    const refused = await handle(post('work.slow'))

    expect(refused.status).toBe(503)
    expect(refused.headers.get('retry-after')).toBe('1')
    expect(await refused.json()).toEqual({
      error: {
        code: 'overloaded',
        message: 'The server is at capacity; try again shortly.',
        retryable: true,
        retryAfterMs: 1000,
      },
    })

    release()
    expect((await Promise.all(held)).map((response) => response.status)).toEqual([200, 200])
    // The slots are free again.
    expect((await handle(post('work.slow'))).status).toBe(200)
  })

  it('frees a slot when a request fails, so failures cannot fill it', async () => {
    const { runtime } = build()
    const handle = createHttpHandler(runtime, { principal: () => principal, maxInFlight: 1 })
    for (let attempt = 0; attempt < 3; attempt++) {
      expect((await handle(post('work.fails'))).status).toBe(500)
    }
  })
})

describe('socket admission', () => {
  it('refuses a frame past its ceiling, naming it, and handles the next once there is room', async () => {
    const { runtime, release, reopen } = build()
    const frames: ServerFrame[] = []
    const session = createSession({
      runtime,
      threads: createThreadRuntime(runtime),
      principal,
      send: (frame) => frames.push(frame),
      maxFramesInFlight: 1,
    })

    // Held: its join reads the record, and the read waits on the gate.
    const first = session.handle({ t: 'topic.join', topic: 'resource/slow/s1' })
    await session.handle({ t: 'topic.join', topic: 'resource/slow/s2' })
    expect(frames).toEqual([
      {
        t: 'error',
        code: 'overloaded',
        message: 'Too many frames in flight on this connection; "topic.join" was not handled.',
        topic: 'resource/slow/s2',
      },
    ])

    release()
    await first
    reopen()
    release()
    await session.handle({ t: 'topic.join', topic: 'resource/slow/s3' })
    expect(frames.filter((frame) => frame.t === 'topic.ready')).toHaveLength(2)
  })
})
