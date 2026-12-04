import { describe, expect, it } from 'vitest'
import type { ServerFrame } from '@praxem/protocol'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { silentSink } from './logger'
import { defineApp } from './plugin'
import { createRuntime } from './runtime'
import { createSession } from './session'
import type { ThreadStore } from './thread'
import { createThreadRuntime } from './thread-runtime'

const principal = { orgId: 'org_1', userId: 'u1' }

async function setup(store: ThreadStore, events: number) {
  const runtime = createRuntime({
    app: defineApp({ plugins: [] }),
    backplane: createMemoryBackplane(),
    threads: store,
    log: silentSink,
  })
  await store.create({ id: 't1', orgId: principal.orgId })
  await runtime.emitThreadEvent('t1', {
    type: 'message.started',
    messageId: 'm',
    role: 'assistant',
  })
  for (let index = 0; index < events; index++) {
    await runtime.emitThreadEvent('t1', {
      type: 'message.part.delta',
      messageId: 'm',
      partId: 'p',
      delta: `${index} `,
    })
  }
  const frames: ServerFrame[] = []
  const session = createSession({
    runtime,
    threads: createThreadRuntime(runtime),
    principal,
    send: (frame) => frames.push(frame),
  })
  return { session, frames }
}

const deltas = (frames: ServerFrame[]) =>
  frames.flatMap((f) =>
    f.t === 'thread.event' && f.event.type === 'message.part.delta' ? [f.event.delta] : [],
  )

describe('replaying a long thread', () => {
  it('reads it a page at a time and delivers every event, in order', async () => {
    const inner = createMemoryThreadStore()
    const reads: Array<number | undefined> = []
    const store: ThreadStore = {
      ...inner,
      readFrom: async (threadId, cursor, limit) => {
        reads.push(limit)
        return inner.readFrom(threadId, cursor, limit)
      },
    }
    const { session, frames } = await setup(store, 2_499)
    await session.handle({ t: 'topic.join', topic: 'thread/t1' })

    // 2,500 events in pages of 1,000: three reads, none of them whole.
    expect(reads).toEqual([1_000, 1_000, 1_000])
    expect(deltas(frames)).toEqual(Array.from({ length: 2_499 }, (_, index) => `${index} `))
    expect(frames.at(-1)).toMatchObject({ t: 'topic.ready' })
  })

  it('still works over a store that ignores the limit', async () => {
    const inner = createMemoryThreadStore()
    const store: ThreadStore = {
      ...inner,
      readFrom: (threadId, cursor) => inner.readFrom(threadId, cursor),
    }
    const { session, frames } = await setup(store, 1_500)
    await session.handle({ t: 'topic.join', topic: 'thread/t1' })

    expect(deltas(frames)).toHaveLength(1_500)
    expect(new Set(deltas(frames)).size).toBe(1_500)
  })

  it('resumes after a cursor across page boundaries', async () => {
    const { session, frames } = await setup(createMemoryThreadStore(), 2_200)
    await session.handle({ t: 'topic.join', topic: 'thread/t1' })
    const cursorAt = (n: number) => {
      const frame = frames[n]
      return frame?.t === 'thread.event' ? frame.cursor : undefined
    }
    const resumeFrom = cursorAt(500)
    frames.length = 0
    await session.handle({ t: 'topic.leave', topic: 'thread/t1' })
    await session.handle({
      t: 'topic.join',
      topic: 'thread/t1',
      ...(resumeFrom ? { cursor: resumeFrom } : {}),
    })

    // Events after index 500 of the log: the started message is index 0.
    expect(deltas(frames)[0]).toBe('500 ')
    expect(deltas(frames)).toHaveLength(2_200 - 500)
  })
})
