import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { actionRef, defineAction } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { defineEvent, subscribe } from './events'
import { createMemoryIdempotencyStore } from './idempotency'
import {
  createMemoryTransactionalOutbox,
  type EnqueueOptions,
  type Job,
  type Runner,
} from './index'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { RuntimeError, createRuntime } from './runtime'
import type { TransactionRunner } from './transaction'

const principal = { orgId: 'acme', userId: 'ana' }

/** A queue keyed on job ids, as BullMQ is, that can be down. */
function keyedQueue() {
  const queued = new Map<string, { job: Job; options: EnqueueOptions }>()
  let down = false
  let refuseNext = false
  const runner: Runner = {
    async enqueue(job, options) {
      if (down) throw new Error('queue down')
      if (refuseNext) {
        refuseNext = false
        throw new Error('enqueue refused, once')
      }
      const key = options.key ?? `unkeyed:${queued.size}`
      if (!queued.has(key)) queued.set(key, { job, options })
      return key
    },
  }
  return {
    runner,
    queued,
    jobs: () => [...queued.values()].map(({ job }) => job),
    goDown: () => void (down = true),
    refuseNext: () => void (refuseNext = true),
  }
}

/**
 * Todos says a todo was completed; mail and audit, which todos knows nothing
 * of, react to it.
 */
function setup(options: { transactional?: boolean; idempotency?: boolean } = {}) {
  const queue = keyedQueue()
  const audits = keyedQueue()
  const memory = createMemoryTransactionalOutbox()
  const plain: TransactionRunner = { run: (work) => work(undefined) }
  const sent: Array<{ todoId: string; by: string | undefined }> = []

  // A contract, so audit can be subscribed to by a plugin that cannot import it.
  const record = actionRef('audit.record', { input: z.object({ todoId: z.string() }) })

  // At least two characters: a payload its type accepts and its schema refuses.
  const completed = defineEvent({ payload: z.object({ todoId: z.string().min(2) }) })
  const cleared = defineEvent()
  // Checked asynchronously and slowly, as a schema that looks something up is.
  const archived = defineEvent({
    payload: z.object({ todoId: z.string() }).refine(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      return true
    }),
  })
  // Shaped like todos' own, but declared nowhere in this app.
  const stranger = defineEvent({ payload: z.object({ todoId: z.string() }) })
  // Declared, and nothing subscribes to it.
  const noted = defineEvent({ payload: z.object({ note: z.string().min(2) }) })

  const todos = definePlugin({
    id: 'todos',
    events: { completed, cleared, archived, noted },
    actions: (action) => ({
      complete: action({
        input: z.object({ todoId: z.string(), thenThrow: z.boolean().optional() }),
        execute: async ({ todoId, thenThrow }, ctx) => {
          await ctx.event.emit(completed, { todoId })
          if (thenThrow) throw new Error('the completion failed after emitting')
        },
      }),
      archiveUnawaited: action({
        input: z.object({ todoId: z.string() }),
        execute: ({ todoId }, ctx) => {
          void ctx.event.emit(archived, { todoId })
        },
      }),
      completeBadly: action({
        execute: async (_input, ctx) => {
          await ctx.event.emit(completed, { todoId: 'x' })
        },
      }),
      clear: action({
        execute: async (_input, ctx) => {
          await ctx.event.emit(cleared)
        },
      }),
      noteBadly: action({
        execute: async (_input, ctx) => {
          await ctx.event.emit(noted, { note: 'x' })
        },
      }),
      emitStranger: action({
        execute: async (_input, ctx) => {
          await ctx.event.emit(stranger, { todoId: 't1' })
        },
      }),
    }),
  })
  const mail = definePlugin({
    id: 'mail',
    actions: {
      notify: defineAction({
        input: z.object({ todoId: z.string() }),
        execute: ({ todoId }, ctx) => void sent.push({ todoId, by: ctx.principal.userId }),
      }),
      tidy: defineAction({ execute: () => undefined }),
    },
    on: (plugin) => [
      subscribe(todos.events.completed, plugin.actions.notify),
      subscribe(todos.events.cleared, plugin.actions.tidy),
      subscribe(todos.events.archived, plugin.actions.notify),
      subscribe(todos.events.completed, record, { runner: 'durable' }),
    ],
  })
  const audit = definePlugin({
    id: 'audit',
    actions: (action) => ({ record: action({ ref: record, execute: () => undefined }) }),
  })

  const runtime = createRuntime({
    app: defineApp({ plugins: [todos, mail, audit] }),
    runners: { background: queue.runner, durable: audits.runner },
    defaultRunner: 'background',
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    ...(options.transactional
      ? { outbox: memory.outbox, transactions: memory.transactions }
      : { transactions: plain }),
    ...(options.idempotency === false ? {} : { idempotency: createMemoryIdempotencyStore() }),
    log: silentSink,
  })
  return {
    runtime,
    queue,
    audits,
    sent,
    outbox: memory.outbox,
    completed,
    cleared,
    archived,
    noted,
    stranger,
  }
}

// Bug class: a reaction that escapes its emitter's rollback, runs as someone
// else, or is lost or doubled between the commit and the queue.
describe('events', () => {
  it.each([false, true])(
    'runs every subscriber with the payload, as who emitted it (transactional: %s)',
    async (transactional) => {
      const { runtime, queue, audits, sent } = setup({ transactional })

      await runtime.invoke('todos.complete', { todoId: 't1' }, { principal })
      await runtime.drainProjections()

      expect(queue.jobs().map((job) => [job.actionId, job.input])).toEqual([
        ['mail.notify', { todoId: 't1' }],
      ])
      // Each subscriber's job goes to the runner its subscription named.
      expect(audits.jobs().map((job) => job.actionId)).toEqual(['audit.record'])

      for (const [jobId, { job }] of queue.queued) await runtime.runJob(job, { jobId })
      expect(sent).toEqual([{ todoId: 't1', by: 'ana' }])
    },
  )

  it.each([false, true])(
    'emits nothing when the action fails after emitting (transactional: %s)',
    async (transactional) => {
      const { runtime, queue, audits } = setup({ transactional })

      await expect(
        runtime.invoke('todos.complete', { todoId: 't1', thenThrow: true }, { principal }),
      ).rejects.toThrow()
      await runtime.drainProjections()

      expect(queue.queued.size + audits.queued.size).toBe(0)
    },
  )

  it('commits an emit the action did not await, its payload still being checked', async () => {
    const { runtime, queue } = setup({ transactional: true })

    await runtime.invoke('todos.archiveUnawaited', { todoId: 't1' }, { principal })
    await runtime.drainProjections()

    expect(queue.jobs().map((job) => job.input)).toEqual([{ todoId: 't1' }])
  })

  it('records the same reactions when a request is retried', async () => {
    const { runtime, queue, outbox } = setup({ transactional: true, idempotency: false })
    queue.goDown()
    const complete = () =>
      runtime.invoke('todos.complete', { todoId: 't1' }, { principal, requestKey: 'r1' })

    await complete()
    await complete()

    // One count for the emit, and each reaction named by its action.
    const ids = (await outbox.pending()).map((record) => record.id)
    expect(ids).toHaveLength(2)
    expect(ids.map((id) => id.replace(/^job:[^:]+:/, ''))).toEqual([
      'event:1:mail.notify',
      'event:1:audit.record',
    ])
  })

  it('emits an event that carries nothing to an action that takes nothing', async () => {
    const { runtime, queue } = setup()

    await runtime.invoke('todos.clear', undefined, { principal })

    expect(queue.jobs().map((job) => job.actionId)).toEqual(['mail.tidy'])
  })

  it('refuses a payload its schema refuses, and schedules nothing', async () => {
    const { runtime, queue, audits } = setup()

    const failure = runtime.invoke('todos.completeBadly', undefined, { principal })

    await expect(failure).rejects.toMatchObject({ code: 'validation_failed' })
    expect(queue.queued.size + audits.queued.size).toBe(0)
  })

  it('refuses a bad payload when nothing is subscribed', async () => {
    const { runtime } = setup()

    const failure = runtime.invoke('todos.noteBadly', undefined, { principal })

    await expect(failure).rejects.toMatchObject({ code: 'validation_failed' })
  })

  it('refuses an event that is not this app’s, however it is named', async () => {
    const { runtime } = setup()

    const failure = runtime.invoke('todos.emitStranger', undefined, { principal })

    await expect(failure).rejects.toBeInstanceOf(RuntimeError)
  })
})

// Bug class: a webhook its sender redelivers, reacted to twice, or a reaction
// lost because another one failed.
describe('emitting from outside an action', () => {
  const stripe = { orgId: 'acme' }

  it('queues each reaction at once, as the principal given', async () => {
    const { runtime, queue, audits, completed } = setup({ transactional: true })

    await runtime.emit(completed, { todoId: 't1' }, { principal: stripe })

    expect(queue.jobs().map((job) => [job.actionId, job.input, job.principal])).toEqual([
      ['mail.notify', { todoId: 't1' }, stripe],
    ])
    expect(audits.jobs().map((job) => job.actionId)).toEqual(['audit.record'])
  })

  it('queues a redelivered webhook once, under its key', async () => {
    const { runtime, queue, audits, completed } = setup()
    const deliver = () =>
      runtime.emit(completed, { todoId: 't1' }, { principal: stripe, key: 'evt_1' })

    await deliver()
    await deliver()

    expect([...queue.queued.keys()]).toEqual(['evt_1:event:todos.completed:mail.notify'])
    expect([...audits.queued.keys()]).toEqual(['evt_1:event:todos.completed:audit.record'])
  })

  it('queues both when one delivery emits two events the same action reacts to', async () => {
    const { runtime, queue, completed, archived } = setup()
    const options = { principal: stripe, key: 'evt_1' }

    await runtime.emit(completed, { todoId: 't1' }, options)
    await runtime.emit(archived, { todoId: 't1' }, options)

    expect([...queue.queued.keys()]).toEqual([
      'evt_1:event:todos.completed:mail.notify',
      'evt_1:event:todos.archived:mail.notify',
    ])
  })

  it('queues nothing when one subscriber refuses a payload the others take', async () => {
    const queue = keyedQueue()
    const paid = defineEvent({ payload: z.object({ amount: z.number() }) })
    const billing = definePlugin({
      id: 'billing',
      events: { paid },
      actions: {
        receipt: defineAction({ input: z.object({ amount: z.number() }), execute: () => {} }),
        refund: defineAction({
          input: z.object({ amount: z.number().positive() }),
          execute: () => {},
        }),
      },
      on: (plugin) => [
        subscribe(paid, plugin.actions.receipt),
        subscribe(paid, plugin.actions.refund),
      ],
    })
    const runtime = createRuntime({
      app: defineApp({ plugins: [billing] }),
      runners: { background: queue.runner },
      defaultRunner: 'background',
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })

    // A webhook redelivered until it succeeds would otherwise queue the
    // receipt again on every attempt.
    const delivery = runtime.emit(paid, { amount: -1 }, { principal: stripe })

    await expect(delivery).rejects.toMatchObject({ code: 'validation_failed' })
    expect(queue.queued.size).toBe(0)
  })

  it('queues on retry the one reaction that failed, without doubling the other', async () => {
    const { runtime, queue, audits, completed } = setup()
    const deliver = () =>
      runtime.emit(completed, { todoId: 't1' }, { principal: stripe, key: 'evt_1' })

    audits.refuseNext()
    await expect(deliver()).rejects.toThrow('enqueue refused, once')
    await deliver()

    expect(queue.queued.size).toBe(1)
    expect(audits.queued.size).toBe(1)
  })

  it('emits an event that carries nothing', async () => {
    const { runtime, queue, cleared } = setup()

    await runtime.emit(cleared, undefined, { principal: stripe })

    expect(queue.jobs().map((job) => job.actionId)).toEqual(['mail.tidy'])
  })

  it('refuses a bad payload, or another app’s event, and queues nothing', async () => {
    const { runtime, queue, audits, completed, noted, stranger } = setup()

    await expect(
      runtime.emit(completed, { todoId: 'x' }, { principal: stripe }),
    ).rejects.toMatchObject({ code: 'validation_failed' })
    await expect(runtime.emit(noted, { note: 'x' }, { principal: stripe })).rejects.toMatchObject({
      code: 'validation_failed',
    })
    await expect(
      runtime.emit(stranger, { todoId: 't1' }, { principal: stripe }),
    ).rejects.toBeInstanceOf(RuntimeError)
    expect(queue.queued.size + audits.queued.size).toBe(0)
  })
})

// Bug class: a subscription that boots and then fails every emit, or that
// waits forever on something never emitted.
describe('subscriptions at boot', () => {
  const happened = defineEvent({ payload: z.object({ id: z.string() }) })
  const source = definePlugin({ id: 'source', events: { happened } })
  const reactor = definePlugin({
    id: 'reactor',
    actions: { react: defineAction({ input: z.object({ id: z.string() }), execute: () => {} }) },
    on: (plugin) => [subscribe(happened, plugin.actions.react)],
  })
  const runners = { background: keyedQueue().runner }

  it('names events by their plugin', () => {
    expect(happened.name).toBe('source.happened')
  })

  it('refuses a subscription to an event whose plugin is not installed', () => {
    expect(() => defineApp({ plugins: [reactor], runners })).toThrow(
      'Plugin "reactor" subscribes to an event that is not in this app: "source.happened"',
    )
  })

  it('refuses subscriptions in a runtime with no runner to run them', () => {
    const boot = (options: { runners?: Record<string, Runner>; defaultRunner?: string }) =>
      createRuntime({
        app: defineApp({ plugins: [source, reactor] }),
        backplane: createMemoryBackplane(),
        threads: createMemoryThreadStore(),
        ...options,
        log: silentSink,
      })

    expect(() => boot({})).toThrow('Cannot run "reactor.react" for "source.happened"')
    // Runners, and none to take what names no runner: every emit would fail.
    expect(() => boot({ runners })).toThrow('no runner')
    expect(() => boot({ runners, defaultRunner: 'background' })).not.toThrow()
  })

  it('refuses a subscription to a runner the runtime does not have', () => {
    const named = definePlugin({
      id: 'named',
      actions: { react: defineAction({ input: z.object({ id: z.string() }), execute: () => {} }) },
      on: (plugin) => [subscribe(happened, plugin.actions.react, { runner: 'durable' })],
    })
    const boot = () =>
      createRuntime({
        app: defineApp({ plugins: [source, named] }),
        backplane: createMemoryBackplane(),
        threads: createMemoryThreadStore(),
        runners,
        defaultRunner: 'background',
        log: silentSink,
      })

    expect(boot).toThrow('on runner "durable": this app declares background')
  })

  it('refuses a subscription to an action not registered in the app', () => {
    const elsewhere = defineAction({ input: z.object({ id: z.string() }), execute: () => {} })
    const orphan = definePlugin({ id: 'orphan', on: [subscribe(happened, elsewhere)] })

    expect(() => defineApp({ plugins: [source, orphan], runners })).toThrow(
      'is not registered in this app',
    )
  })

  it('refuses an action instance or a contract other than the one registered', () => {
    // Registered under the same id by a copy of reactor this app does not install.
    const copy = defineAction({ input: z.object({ id: z.string() }), execute: () => {} })
    definePlugin({ id: 'reactor', actions: { react: copy } })
    const byInstance = definePlugin({ id: 'byInstance', on: [subscribe(happened, copy)] })
    // A contract declared again rather than imported from the one implemented.
    const contract = actionRef('audit.record', { input: z.object({ id: z.string() }) })
    const again = actionRef('audit.record', { input: z.object({ id: z.string() }) })
    const audit = definePlugin({
      id: 'audit',
      actions: (action) => ({ record: action({ ref: contract, execute: () => {} }) }),
    })
    const byContract = definePlugin({ id: 'byContract', on: [subscribe(happened, again)] })

    expect(() => defineApp({ plugins: [source, reactor, byInstance] })).toThrow(
      'but not as registered in this app',
    )
    expect(() => defineApp({ plugins: [source, audit, byContract] })).toThrow(
      'but not as registered in this app',
    )
    expect(() =>
      defineApp({
        plugins: [source, audit, definePlugin({ id: 'ok', on: [subscribe(happened, contract)] })],
      }),
    ).not.toThrow()
  })

  it('refuses one action subscribed to one event twice', () => {
    const twice = definePlugin({
      id: 'twice',
      actions: { react: defineAction({ input: z.object({ id: z.string() }), execute: () => {} }) },
      on: (plugin) => [
        subscribe(happened, plugin.actions.react),
        subscribe(happened, plugin.actions.react, { runner: 'durable' }),
      ],
    })

    expect(() => defineApp({ plugins: [source, twice] })).toThrow(
      '"twice.react" is subscribed to "source.happened" twice',
    )
  })
})
