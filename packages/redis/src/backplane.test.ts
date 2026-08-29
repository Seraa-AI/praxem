import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { ServerFrame } from '@noda/protocol'
import type { BackplaneMessage } from '@noda/core'
import { createRedisBackplane } from './backplane'
import { connect, keyspace, type RedisClient } from './client'

const url = process.env.NODA_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379'

let publisher: RedisClient
let subscriber: RedisClient
const opened: RedisClient[] = []

beforeAll(async () => {
  const one = connect(url)
  const two = connect(url)
  publisher = one.client
  subscriber = two.client
  opened.push(publisher, subscriber)
  await Promise.all([one.ready(), two.ready()])
})

afterEach(async () => {
  await subscriber.unsubscribe().catch(() => {})
  subscriber.removeAllListeners('message')
})

afterAll(async () => {
  for (const client of opened) await client.quit().catch(() => {})
})

const backplane = (onError?: (error: unknown) => void) =>
  createRedisBackplane(publisher, subscriber, {
    key: keyspace(`test_${Math.trunc(performance.now() * 1000)}`),
    ...(onError ? { onError } : {}),
  })

const frame = (id: string): ServerFrame => ({
  t: 'resource.updated',
  resource: { type: 'todo', id },
  data: { id, title: 'crossed a process' },
})

/** Waits for a condition without pinning a sleep to a guessed duration. */
const eventually = async (check: () => boolean) => {
  await vi.waitFor(() => expect(check()).toBe(true), { timeout: 2000, interval: 10 })
}

it('makes every local subscriber wait for the shared Redis subscription', async () => {
  let release!: () => void
  const subscribed = new Promise<number>((resolve) => {
    release = () => resolve(1)
  })
  const fakeSubscriber = Object.assign(new EventEmitter(), {
    subscribe: vi.fn(() => subscribed),
    unsubscribe: vi.fn(async () => 0),
  }) as unknown as RedisClient
  const fakePublisher = { publish: vi.fn(async () => 1) } as unknown as RedisClient
  const plane = createRedisBackplane(fakePublisher, fakeSubscriber, {
    key: keyspace('shared-readiness'),
  })

  const first = plane.subscribe('todo/shared', () => {})
  const second = plane.subscribe('todo/shared', () => {})
  let secondReady = false
  void second.then(() => {
    secondReady = true
  })
  await Promise.resolve()
  expect(secondReady).toBe(false)
  await vi.waitFor(() => expect(fakeSubscriber.subscribe).toHaveBeenCalledTimes(1))

  release()
  const subscriptions = await Promise.all([first, second])
  expect(secondReady).toBe(true)
  for (const subscription of subscriptions) subscription.close()
})

it('cleans up every waiter when the shared Redis subscription fails', async () => {
  let rejectSubscribe!: (error: Error) => void
  const failed = new Promise<number>((_resolve, reject) => {
    rejectSubscribe = reject
  })
  const fakeSubscriber = Object.assign(new EventEmitter(), {
    subscribe: vi
      .fn()
      .mockImplementationOnce(() => failed)
      .mockResolvedValue(1),
    unsubscribe: vi.fn(async () => 0),
  }) as unknown as RedisClient
  const fakePublisher = { publish: vi.fn(async () => 1) } as unknown as RedisClient
  const plane = createRedisBackplane(fakePublisher, fakeSubscriber, {
    key: keyspace('failed-shared-readiness'),
  })

  const first = plane.subscribe('todo/shared', () => {})
  const second = plane.subscribe('todo/shared', () => {})
  await vi.waitFor(() => expect(fakeSubscriber.subscribe).toHaveBeenCalledTimes(1))

  rejectSubscribe(new Error('Redis went away'))
  await expect(first).rejects.toThrow('Redis went away')
  await expect(second).rejects.toThrow('Redis went away')

  // No failed waiter remains in the handler map: retrying is a real Redis
  // subscription, not a false success backed by a dead local listener set.
  const retried = await plane.subscribe('todo/shared', () => {})
  expect(fakeSubscriber.subscribe).toHaveBeenCalledTimes(2)
  retried.close()
})

describe.runIf(process.env.NODA_SKIP_REDIS !== '1')('redis backplane', () => {
  it('delivers a published frame to a subscriber', async () => {
    const plane = backplane()
    const received: BackplaneMessage[] = []
    const subscription = await plane.subscribe('todo/1', (f) => void received.push(f))

    await plane.publish('todo/1', frame('todo_1'))
    await eventually(() => received.length === 1)

    expect(received[0]).toMatchObject({ t: 'resource.updated', resource: { id: 'todo_1' } })
    subscription.close()
  })

  it('does not lose a frame published immediately after subscribing', async () => {
    const plane = backplane()
    const received: BackplaneMessage[] = []

    // `subscribe` must be settled before it returns, or this publish lands
    // while the subscription is still in flight and is dropped — the same race
    // the thread join boundary exists to close, one layer down.
    const subscription = await plane.subscribe('todo/2', (f) => void received.push(f))
    await plane.publish('todo/2', frame('todo_2'))

    await eventually(() => received.length === 1)
    subscription.close()
  })

  it('gives every subscriber to one topic the frame, over one subscription', async () => {
    const plane = backplane()
    const a: BackplaneMessage[] = []
    const b: BackplaneMessage[] = []

    const first = await plane.subscribe('todo/3', (f) => void a.push(f))
    const second = await plane.subscribe('todo/3', (f) => void b.push(f))

    await plane.publish('todo/3', frame('todo_3'))
    await eventually(() => a.length === 1 && b.length === 1)

    // One tab closing must not deafen the other.
    first.close()
    await plane.publish('todo/3', frame('todo_3_again'))
    await eventually(() => b.length === 2)
    expect(a).toHaveLength(1)

    second.close()
  })

  it('stops delivering after the last subscription closes', async () => {
    const plane = backplane()
    const received: BackplaneMessage[] = []
    const subscription = await plane.subscribe('todo/4', (f) => void received.push(f))

    subscription.close()
    await plane.publish('todo/4', frame('todo_4'))
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(received).toHaveLength(0)
  })

  it('keeps delivering to the others when one handler throws', async () => {
    const errors: unknown[] = []
    const plane = backplane((error) => void errors.push(error))
    const received: BackplaneMessage[] = []

    const bad = await plane.subscribe('todo/5', () => {
      throw new Error('renderer blew up')
    })
    const good = await plane.subscribe('todo/5', (f) => void received.push(f))

    await plane.publish('todo/5', frame('todo_5'))
    await eventually(() => received.length === 1)
    expect(errors).toHaveLength(1)

    bad.close()
    good.close()
  })

  it('drops a payload it cannot decode rather than taking the connection down', async () => {
    const errors: unknown[] = []
    const key = keyspace('test_malformed')
    const plane = createRedisBackplane(publisher, subscriber, {
      key,
      onError: (error) => void errors.push(error),
    })

    const received: BackplaneMessage[] = []
    const subscription = await plane.subscribe('todo/6', (f) => void received.push(f))

    await publisher.publish(key('topic', 'todo/6'), 'not json')
    await eventually(() => errors.length === 1)

    // And the subscription still works afterwards.
    await plane.publish('todo/6', frame('todo_6'))
    await eventually(() => received.length === 1)

    subscription.close()
  })
})
