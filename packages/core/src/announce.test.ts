import { describe, expect, it } from 'vitest'
import { announcements } from './announce'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { silentSink } from './logger'
import { createMemoryOutbox, createMemoryTransactionalOutbox } from './outbox'
import { defineApp } from './plugin'
import { createRuntime } from './runtime'
import { defaultTopicScheme, type TopicScheme } from './topics'

const note = { type: 'note', id: 'n1' }

function setup(options: { topics?: TopicScheme; transactional?: boolean } = {}) {
  const backplane = createMemoryBackplane()
  const frames: Array<{ topic: string; t: string }> = []
  const watch = (topic: string) =>
    void backplane.subscribe(topic, (frame) => void frames.push({ topic, t: frame.t }))
  const memory = createMemoryTransactionalOutbox()
  const runtime = createRuntime({
    app: defineApp({ plugins: [] }),
    backplane,
    threads: createMemoryThreadStore(),
    outbox: options.transactional ? memory.outbox : createMemoryOutbox(),
    transactions: memory.transactions,
    ...(options.topics ? { topics: options.topics } : {}),
    log: silentSink,
  })
  return { runtime, frames, watch, outbox: memory.outbox, transactions: memory.transactions }
}

describe('runtime.announce', () => {
  it('tells watchers of a record and of a list to read again', async () => {
    const { runtime, frames, watch } = setup()
    watch('resource/note/n1')
    watch('collection/notes:org1')
    await runtime.announce([{ resource: note }, { collection: 'notes:org1' }])
    await runtime.drainProjections()

    expect(frames).toEqual([
      { topic: 'resource/note/n1', t: 'resource.invalidated' },
      { topic: 'collection/notes:org1', t: 'collection.invalidated' },
    ])
  })

  it('goes out only if the write it was recorded with commits', async () => {
    const { runtime, frames, watch, transactions } = setup({ transactional: true })
    watch('resource/note/n1')

    await expect(
      transactions.run(async (tx) => {
        await runtime.announce([{ resource: note }], { tx })
        throw new Error('the body could not be saved')
      }),
    ).rejects.toThrow()
    await runtime.drainProjections()
    expect(frames).toEqual([])

    await transactions.run((tx) => runtime.announce([{ resource: note }], { tx }))
    await runtime.drainProjections()
    expect(frames).toEqual([{ topic: 'resource/note/n1', t: 'resource.invalidated' }])
  })
})

describe('announcements', () => {
  it('re-checks the sockets a revocation names', async () => {
    const { runtime, frames, watch } = setup()
    watch('control/sessions')
    await runtime.announce([{ revalidate: { userId: 'bob' } }, { revalidate: {} }])
    await runtime.drainProjections()

    expect(frames).toEqual([
      { topic: 'control/sessions', t: 'sessions.revalidate' },
      { topic: 'control/sessions', t: 'sessions.revalidate' },
    ])
    const [bob, everyone] = announcements([{ revalidate: { userId: 'bob' } }, { revalidate: {} }])
    expect(bob?.frame).toEqual({ t: 'sessions.revalidate', userId: 'bob' })
    expect(everyone?.frame).toEqual({ t: 'sessions.revalidate' })
  })

  it('names topics as the runtime does, under the same scheme', async () => {
    const topics: TopicScheme = {
      ...defaultTopicScheme,
      resource: (type, id) => `acme/${type}/${id}`,
    }
    const { runtime, frames, watch } = setup({ topics })
    watch('acme/note/n1')
    // What another process would append: same scheme, no runtime.
    const [record] = announcements([{ resource: note }], { topics, source: 'collab' })
    expect(record).toMatchObject({ topic: 'acme/note/n1', invocationId: 'collab' })

    await runtime.announce([{ resource: note }])
    await runtime.drainProjections()
    expect(frames).toEqual([{ topic: 'acme/note/n1', t: 'resource.invalidated' }])
  })
})
