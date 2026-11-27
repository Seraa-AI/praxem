import { describe, expect, it } from 'vitest'
import { createMemoryBackplane } from './backplane'
import { createMemoryOutbox, createProjectionWorker } from './outbox'
import type { Outbox, ProjectionRecord } from './outbox'

const record = (id: string): ProjectionRecord => ({
  id,
  topic: 'collection/item.list',
  frame: { t: 'collection.invalidated', collection: 'item.list' },
  invocationId: 'inv_1',
  createdAt: new Date(0).toISOString(),
})

function failing(part: 'pending' | 'markDelivered'): Outbox {
  const inner = createMemoryOutbox()
  void inner.append([record('p1')])
  return {
    ...inner,
    [part]: async () => {
      throw new Error(`${part} failed`)
    },
  }
}

describe('projection worker', () => {
  it.each(['pending', 'markDelivered'] as const)(
    'reports a failed %s instead of rejecting, and leaves the record for the next pass',
    async (part) => {
      const errors: Array<{ message: string; record: string | undefined }> = []
      const worker = createProjectionWorker({
        outbox: failing(part),
        backplane: createMemoryBackplane(),
        onError: (error, failed) =>
          errors.push({
            message: error instanceof Error ? error.message : String(error),
            record: failed?.id,
          }),
      })

      await expect(worker.drain()).resolves.toBe(0)
      expect(errors).toEqual([{ message: `${part} failed`, record: undefined }])
    },
  )

  it('waits for a pass already running when stopped, and starts none after', async () => {
    const outbox = createMemoryOutbox()
    await outbox.append([record('p1')])
    let release = () => {}
    const published: string[] = []
    const worker = createProjectionWorker({
      outbox,
      backplane: {
        ...createMemoryBackplane(),
        publish: async (topic) => {
          await new Promise<void>((resolve) => (release = resolve))
          published.push(topic)
        },
      },
    })

    const pass = worker.drain()
    let stopped = false
    const stopping = worker.stop().then(() => (stopped = true))
    await new Promise((resolve) => setTimeout(resolve, 5))
    // Still delivering, so `stop` has not resolved: closing storage now would
    // pull it out from under the pass.
    expect(stopped).toBe(false)

    release()
    await stopping
    await expect(pass).resolves.toBe(1)
    await outbox.append([record('p2')])
    await expect(worker.drain()).resolves.toBe(0)
    expect(published).toEqual(['collection/item.list'])
  })

  it('delivers what was committed during a running pass, without waiting for the timer', async () => {
    const outbox = createMemoryOutbox()
    await outbox.append([record('first')])
    let release = () => {}
    const published: string[] = []
    let gated = true
    const worker = createProjectionWorker({
      outbox,
      backplane: {
        ...createMemoryBackplane(),
        publish: async (_topic, frame) => {
          if (gated) {
            gated = false
            await new Promise<void>((resolve) => (release = resolve))
          }
          published.push(frame.t)
        },
      },
    })

    const running = worker.drain()
    // Committed while the first pass is mid-publish, which already read the outbox.
    await outbox.append([record('second')])
    void worker.drain()
    release()
    await running

    expect(published).toHaveLength(2)
    expect(await outbox.pending()).toEqual([])
  })

  it('drains a backlog larger than one batch in one call', async () => {
    const outbox = createMemoryOutbox()
    await outbox.append(Array.from({ length: 250 }, (_, index) => record(`r${index}`)))
    const worker = createProjectionWorker({
      outbox,
      backplane: createMemoryBackplane(),
      batchSize: 100,
    })

    await expect(worker.drain()).resolves.toBe(250)
    expect(await outbox.pending()).toEqual([])
  })
})
