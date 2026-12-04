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

/** A thread log whose replay waits until the test lets it finish. */
function gatedThreads() {
  const inner = createMemoryThreadStore()
  let open = () => {}
  const gate = new Promise<void>((resolve) => (open = resolve))
  const store: ThreadStore = {
    ...inner,
    // The first thing every replay asks, whether or not there is history.
    describeResume: async (threadId, cursor) => {
      await gate
      return inner.describeResume(threadId, cursor)
    },
  }
  return { store, open }
}

const event = (n: number): ServerFrame => ({
  t: 'thread.event',
  threadId: 'busy',
  event: { type: 'message.part.delta', messageId: 'm1', partId: 'p1', delta: `${n}` },
})

async function joinWhileBusy(maxHeldFrames: number, published: number) {
  const { store, open } = gatedThreads()
  const runtime = createRuntime({
    app: defineApp({ plugins: [] }),
    backplane: createMemoryBackplane(),
    threads: store,
    log: silentSink,
  })
  await store.create({ id: 'busy', orgId: 'org_1' })
  const frames: ServerFrame[] = []
  const overloads: string[] = []
  const session = createSession({
    runtime,
    threads: createThreadRuntime(runtime),
    principal,
    send: (frame) => frames.push(frame),
    maxHeldFrames,
    overloaded: (reason) => overloads.push(reason),
  })

  const joining = session.handle({ t: 'topic.join', topic: 'thread/busy' })
  await new Promise((resolve) => setTimeout(resolve, 5))
  for (let n = 1; n <= published; n++) await runtime.publish('thread/busy', event(n))
  open()
  await joining
  // Anything published after the join settles.
  await runtime.publish('thread/busy', event(published + 1))
  await new Promise((resolve) => setTimeout(resolve, 5))
  return { frames, overloads }
}

describe('a join that cannot keep up', () => {
  it('holds what fits, and delivers it after the replay', async () => {
    const { frames, overloads } = await joinWhileBusy(3, 3)
    expect(frames.map((frame) => frame.t)).toEqual([
      'thread.event',
      'thread.event',
      'thread.event',
      'topic.ready',
      'thread.event',
    ])
    expect(overloads).toEqual([])
  })

  it('refuses the join once the buffer would pass its ceiling, and says so', async () => {
    const { frames, overloads } = await joinWhileBusy(3, 4)

    expect(frames).toEqual([
      {
        t: 'error',
        code: 'overloaded',
        message: '"thread/busy" published faster than its replay could finish',
        topic: 'thread/busy',
      },
    ])
    // No `topic.ready` for frames it can no longer deliver, and nothing after:
    // the transport is told to drop the connection instead.
    expect(overloads).toHaveLength(1)
  })
})
