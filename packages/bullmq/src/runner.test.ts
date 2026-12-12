import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { Queue } from 'bullmq'
import {
  RuntimeError,
  createMemoryBackplane,
  createMemoryIdempotencyStore,
  createMemoryThreadStore,
  createRuntime,
  defineApp,
  definePlugin,
  silentSink,
  defineEvent,
  runJobOptions,
  subscribe,
  type AnyPlugin,
  type JobConsumer,
} from '@praxem/core'
import { jobIdOf } from './keys'
import { queues, type JobFailure } from './queues'
import type { BullmqOptions } from './plan'
import type { BullmqJobOptions } from './queues'
import { bullmq, connectionFromUrl, type BullmqRunner } from './runner'

// What an app declares to offer BullMQ's own options at its schedule calls.
declare module '@praxem/core' {
  interface RunnerOptions {
    background: BullmqJobOptions
  }
}

const url = process.env.PRAXEM_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379'
const principal = { orgId: 'acme', userId: 'ana' }

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/**
 * A runtime on a real BullMQ, under a prefix of its own so tests never see
 * each other's jobs, and a way to look at each queue as BullMQ holds it.
 */
async function boot(
  plugins: readonly AnyPlugin[],
  options: Partial<BullmqOptions> = {},
  /** Runs before the runner starts, as a harness pausing ahead of the app does. */
  beforeStart?: (runner: BullmqRunner) => Promise<void>,
) {
  const prefix = `praxem-test-${randomUUID()}`
  const runner = bullmq({ connection: url, prefix, ...options })
  const runtime = createRuntime({
    app: defineApp({ plugins }),
    runners: { background: runner },
    defaultRunner: 'background',
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    idempotency: createMemoryIdempotencyStore(),
    log: silentSink,
  })
  const context = { runtime, log: runtime.log, signal: new AbortController().signal }
  await beforeStart?.(runner)
  await runner.onStart?.(context)

  const inspected = new Map<string, Queue>()
  const inspect = (name: string): Queue => {
    const held = inspected.get(name)
    if (held) return held
    const opened = new Queue(name, { connection: connectionFromUrl(url), prefix })
    inspected.set(name, opened)
    return opened
  }
  let consumer: JobConsumer | undefined
  cleanups.push(async () => {
    await consumer?.close()
    await runner.onStop?.(context)
    for (const opened of inspected.values()) {
      await opened.obliterate({ force: true })
      await opened.close()
    }
  })
  return {
    runtime,
    runner,
    inspect,
    consume: async () => {
      consumer = await runner.consume?.(async (job, jobId, delivery) => {
        await runtime.runJob(job, runJobOptions(jobId, delivery))
      })
    },
  }
}

/** Mail owns `email` and sends there; todos uses the default queue. */
function plugins(ran: string[], behaviour: { refuse?: RuntimeError; busyOnce?: boolean } = {}) {
  let busy = behaviour.busyOnce ?? false
  const mail = definePlugin({
    id: 'mail',
    extensions: [queues({ queues: { email: { concurrency: 2 } }, default: 'email' })],
    actions: (action) => ({
      send: action({
        input: z.object({ to: z.string() }),
        execute: ({ to }) => {
          if (behaviour.refuse) throw behaviour.refuse
          if (busy) {
            busy = false
            throw new RuntimeError('unavailable', 'busy', { retryable: true, retryAfterMs: 50 })
          }
          ran.push(`send:${to}`)
        },
      }),
    }),
  })
  const todos = definePlugin({
    id: 'todos',
    actions: (action) => ({ run: action({ execute: () => void ran.push('run') }) }),
  })
  return [mail, todos]
}

// Bug class: a job on the wrong queue, run twice, lost, or retried when no
// retry can help.
describe('bullmq runner', () => {
  it('puts each job on its queue, and each queue’s worker runs it', async () => {
    const ran: string[] = []
    const { runtime, inspect, consume } = await boot(plugins(ran))

    await runtime.schedule('mail.send', { to: 'ana' }, { key: 'welcome' }, { principal })
    await runtime.schedule('todos.run', undefined, { key: 'nightly' }, { principal })

    expect(await inspect('email').getJob('welcome')).toBeDefined()
    expect(await inspect('praxem').getJob('welcome')).toBeUndefined()
    expect(await inspect('praxem').getJob('nightly')).toBeDefined()

    await consume()
    await waitFor(async () => ran.length === 2)
    expect(ran.sort()).toEqual(['run', 'send:ana'])
  })

  it('takes the keys Praxem makes, and queues one intent once', async () => {
    const { runtime, inspect } = await boot(plugins([]))
    // An event reaction's key has four parts; a bare number is a key too.
    const keys = ['praxem_r1:event:1:mail.send', '42']

    for (const key of [...keys, ...keys]) {
      await runtime.schedule('mail.send', { to: 'ana' }, { key }, { principal })
    }

    const counts = await inspect('email').getJobCounts('waiting')
    expect(counts.waiting).toBe(2)
    expect(await inspect('email').getJob(jobIdOf(keys[0] ?? ''))).toBeDefined()
  })

  it('runs the action under the key the runtime chose', async () => {
    const seen: string[] = []
    const { runtime, consume } = await boot(plugins([]))
    const run = runtime.runJob.bind(runtime)
    runtime.runJob = async (job, options) => {
      seen.push(options.jobId)
      return run(job, options)
    }

    await runtime.schedule(
      'mail.send',
      { to: 'ana' },
      { key: 'r1:event:1:mail.send' },
      { principal },
    )
    await consume()

    await waitFor(async () => seen.length === 1)
    expect(seen).toEqual(['r1:event:1:mail.send'])
  })

  it('fails a terminal refusal for good, on its first attempt', async () => {
    const refuse = new RuntimeError('forbidden', 'not yours')
    const { runtime, inspect, consume } = await boot(plugins([], { refuse }))

    await runtime.schedule('mail.send', { to: 'ana' }, { key: 'denied' }, { principal })
    await consume()

    await waitFor(async () => (await inspect('email').getJobCounts('failed')).failed === 1)
    const job = await inspect('email').getJob('denied')
    expect(job?.attemptsMade).toBe(1)
    expect(job?.opts.attempts).toBe(3)
  })

  it('waits out a refusal with a known while, without spending an attempt', async () => {
    const ran: string[] = []
    const { runtime, inspect, consume } = await boot(plugins(ran, { busyOnce: true }))

    await runtime.schedule('mail.send', { to: 'ana' }, { key: 'patient' }, { principal })
    await consume()

    await waitFor(async () => ran.length === 1)
    const job = await inspect('email').getJob('patient')
    expect(job?.data).toMatchObject({ deferrals: 1 })
    expect((await inspect('email').getJobCounts('failed')).failed).toBe(0)
  })

  it('takes back a delayed job, and a repeating one, from whichever queue holds it', async () => {
    const { runtime, inspect } = await boot(plugins([]))

    await runtime.schedule(
      'mail.send',
      { to: 'ana' },
      { key: 'later', delayMs: 60_000 },
      { principal },
    )
    await runtime.schedule(
      'todos.run',
      undefined,
      { runner: 'background', key: 'tick:1', repeat: { every: 60_000 } },
      { principal },
    )
    expect(await inspect('email').getJob('later')).toBeDefined()
    expect(await inspect('praxem').getJobSchedulersCount()).toBe(1)

    await runtime.unschedule('later')
    await runtime.unschedule('tick:1')

    expect(await inspect('email').getJob('later')).toBeUndefined()
    expect(await inspect('praxem').getJobSchedulersCount()).toBe(0)
  })

  it('works only the queues this process is told to', async () => {
    const ran: string[] = []
    const { runtime, inspect, consume } = await boot(plugins(ran), { consume: ['email'] })

    await runtime.schedule('todos.run', undefined, { key: 'stays' }, { principal })
    await runtime.schedule('mail.send', { to: 'ana' }, { key: 'goes' }, { principal })
    await consume()

    await waitFor(async () => ran.length === 1)
    expect(ran).toEqual(['send:ana'])
    expect(await (await inspect('praxem').getJob('stays'))?.getState()).toBe('waiting')
  })

  it('fails for good a job that is not Praxem’s', async () => {
    const { inspect, consume } = await boot(plugins([]))

    await inspect('email').add('mail.send', { hello: 'world' }, { jobId: 'junk', attempts: 3 })
    await consume()

    await waitFor(async () => (await inspect('email').getJobCounts('failed')).failed === 1)
    const job = await inspect('email').getJob('junk')
    expect(job?.attemptsMade).toBe(1)
    expect(job?.failedReason).toContain('is not a Praxem job')
  })
})

// Bug class: a hook that never fires, fires for the wrong outcome, or takes
// the worker down with it.
describe('bullmq hooks and handlers', () => {
  it('tells the plugin’s and the app’s hooks when a job dies, and keeps working', async () => {
    const plugin: JobFailure[] = []
    const app: string[] = []
    const ran: string[] = []
    let refuse = true
    const mail = definePlugin({
      id: 'mail',
      extensions: [
        queues(
          { queues: { email: {} }, default: 'email' },
          { server: () => ({ email: { on: { dead: (event) => void plugin.push(event) } } }) },
        ),
      ],
      actions: (action) => ({
        send: action({
          input: z.object({ to: z.string() }),
          execute: ({ to }) => {
            if (refuse) {
              refuse = false
              throw new RuntimeError('forbidden', 'not yours')
            }
            ran.push(to)
          },
        }),
      }),
    })
    const { runtime, consume } = await boot([mail], {
      queues: {
        email: {
          on: {
            // A hook that throws is reported; the next job still runs.
            dead: () => {
              throw new Error('pager down')
            },
            completed: ({ job }) => void app.push(`done:${job.name}`),
          },
        },
      },
    })

    await runtime.schedule('mail.send', { to: 'ana' }, { key: 'denied' }, { principal })
    await consume()
    await waitFor(async () => plugin.length === 1)
    await runtime.schedule('mail.send', { to: 'bo' }, { key: 'allowed' }, { principal })

    await waitFor(async () => app.length === 1)
    expect(plugin[0]?.job.name).toBe('mail.send')
    expect(plugin[0]?.error.message).toBe('not yours')
    expect(plugin[0]?.queue).toBe('email')
    expect(ran).toEqual(['bo'])
    expect(app).toEqual(['done:mail.send'])
  })

  it('says a job failed and will retry, apart from failing for good', async () => {
    const outcomes: string[] = []
    let failures = 0
    const flaky = definePlugin({
      id: 'flaky',
      actions: (action) => ({
        call: action({
          execute: () => {
            failures += 1
            if (failures === 1) throw new Error('timeout')
          },
        }),
      }),
    })
    const { runtime, consume } = await boot([flaky], {
      defaults: { backoff: { type: 'fixed', delay: 10 } },
      queues: {
        praxem: {
          on: {
            failed: ({ error }) => void outcomes.push(`failed:${error.message}`),
            dead: () => void outcomes.push('dead'),
            completed: () => void outcomes.push('completed'),
          },
        },
      },
    })

    await runtime.schedule('flaky.call', undefined, { key: 'flaky' }, { principal })
    await consume()

    await waitFor(async () => outcomes.includes('completed'))
    expect(outcomes).toEqual(['failed:"flaky.call" failed.', 'completed'])
  })

  it('runs a job by its handler’s name, added to the queue directly', async () => {
    const handled: unknown[] = []
    const { runner, inspect, consume } = await boot(plugins([]), {
      queues: {
        email: {
          handlers: {
            'legacy.bounce': async (job, { queue }) => {
              handled.push({ queue, data: job.data })
              return 'ok'
            },
          },
        },
      },
    })

    await runner.queue('email').add('legacy.bounce', { address: 'x@y' }, { jobId: 'bounce-1' })
    await consume()

    await waitFor(async () => handled.length === 1)
    expect(handled).toEqual([{ queue: 'email', data: { address: 'x@y' } }])
    await waitFor(async () => (await inspect('email').getJob('bounce-1'))?.returnvalue === 'ok')
  })

  it('refuses to hand out a queue before start, or one it does not have', async () => {
    const early = bullmq({ connection: url })
    expect(() => early.queue('praxem')).toThrow('before the runner started')

    const { runner } = await boot(plugins([]))
    expect(() => runner.queue('emial')).toThrow('no such queue. This app has praxem, email')
  })
})

// Bug class: a job lost, doubled or misjudged at the seams between Praxem's
// keys and BullMQ's ids, retries and options.
describe('bullmq jobs at the seams', () => {
  it('queues a replacement once the job it replaces has finished, and refuses while it runs', async () => {
    let release = () => {}
    let runs = 0
    const slow = definePlugin({
      id: 'slow',
      actions: (action) => ({
        go: action({
          execute: async () => {
            runs += 1
            if (runs === 1) await new Promise<void>((resolve) => (release = resolve))
          },
        }),
      }),
    })
    const { runtime, consume } = await boot([slow])
    const replace = () =>
      runtime.schedule('slow.go', undefined, { key: 'debounce', replace: true }, { principal })

    await runtime.schedule('slow.go', undefined, { key: 'debounce' }, { principal })
    await consume()
    await waitFor(async () => runs === 1)

    await expect(replace()).rejects.toThrow('while the job under it is running')
    release()
    await new Promise((resolve) => setTimeout(resolve, 100))
    // Finished and kept under its id, which a plain add would quietly keep.
    await replace()

    await waitFor(async () => runs === 2)
  })

  it('gives a job scheduled without a key a key of its own, that cancels it', async () => {
    const { runtime, inspect } = await boot(plugins([]))

    const first = await runtime.schedule('todos.run', undefined, { delayMs: 60_000 }, { principal })
    const second = await runtime.schedule(
      'todos.run',
      undefined,
      { delayMs: 60_000 },
      { principal },
    )
    await runtime.unschedule(first)

    expect(first).toMatch(/^job_/)
    expect(first).not.toBe(second)
    expect((await inspect('praxem').getJobCounts('delayed')).delayed).toBe(1)
  })

  it('says a job is dead once it is out of attempts', async () => {
    const outcomes: string[] = []
    const broken = definePlugin({
      id: 'broken',
      actions: (action) => ({
        call: action({
          execute: () => {
            throw new Error('down')
          },
        }),
      }),
    })
    const { runtime, consume } = await boot([broken], {
      queues: {
        praxem: {
          attempts: 2,
          backoff: { type: 'fixed', delay: 10 },
          on: {
            failed: () => void outcomes.push('failed'),
            dead: () => void outcomes.push('dead'),
          },
        },
      },
    })

    await runtime.schedule('broken.call', undefined, { key: 'broken' }, { principal })
    await consume()

    await waitFor(async () => outcomes.includes('dead'))
    expect(outcomes).toEqual(['failed', 'dead'])
  })

  it('tells the action which attempt this is', async () => {
    const attempts: Array<number | undefined> = []
    const flaky = definePlugin({
      id: 'flaky',
      actions: (action) => ({
        call: action({
          execute: (_input, ctx) => {
            attempts.push(ctx.execution.attempt)
            if (attempts.length === 1) throw new Error('down the first time')
          },
        }),
      }),
    })
    const { runtime, consume } = await boot([flaky], {
      queues: { praxem: { attempts: 3, backoff: { type: 'fixed', delay: 10 } } },
    })

    await runtime.schedule('flaky.call', undefined, { key: 'flaky' }, { principal })
    await consume()

    await waitFor(async () => attempts.length === 2)
    expect(attempts).toEqual([1, 2])
  })

  it('stops waiting out a refusal after maxDeferrals, and spends an attempt', async () => {
    const busy = definePlugin({
      id: 'busy',
      actions: (action) => ({
        call: action({
          execute: () => {
            throw new RuntimeError('unavailable', 'busy', { retryable: true, retryAfterMs: 20 })
          },
        }),
      }),
    })
    const { runtime, inspect, consume } = await boot([busy], {
      queues: { praxem: { attempts: 1, maxDeferrals: 2 } },
    })

    await runtime.schedule('busy.call', undefined, { key: 'busy' }, { principal })
    await consume()

    await waitFor(async () => (await inspect('praxem').getJobCounts('failed')).failed === 1)
    const job = await inspect('praxem').getJob('busy')
    expect(job?.data).toMatchObject({ deferrals: 2 })
  })

  it('hands BullMQ a schedule’s own options, and refuses ones it would misread', async () => {
    const { runtime, inspect } = await boot(plugins([]))

    await runtime.schedule(
      'todos.run',
      undefined,
      {
        runner: 'background',
        key: 'tuned',
        priority: 5,
        lifo: true,
        attempts: 4,
        backoff: { type: 'fixed', delay: 7 },
      },
      { principal },
    )

    expect((await inspect('praxem').getJob('tuned'))?.opts).toMatchObject({
      priority: 5,
      lifo: true,
      attempts: 4,
      backoff: { type: 'fixed', delay: 7 },
    })
    await expect(
      runtime.schedule(
        'todos.run',
        undefined,
        { runner: 'background', priority: 2_097_152 },
        { principal },
      ),
    ).rejects.toThrow('priority: must be at most 2097151')
  })

  it('refuses a job whose arming is not a string', async () => {
    const { inspect, consume } = await boot(plugins([]))

    await inspect('praxem').add(
      'todos.run',
      { actionId: 'todos.run', principal, arming: {} },
      { jobId: 'forged', attempts: 3 },
    )
    await consume()

    await waitFor(async () => (await inspect('praxem').getJobCounts('failed')).failed === 1)
    expect((await inspect('praxem').getJob('forged'))?.failedReason).toContain(
      'is not a Praxem job',
    )
  })
})

// Bug class: a schedule BullMQ would misread taken quietly, a rule fired in
// the wrong zone, or a refusal an outbox would offer again for ever.
describe('bullmq schedule options', () => {
  it.each([
    [
      'a misspelt time zone',
      { key: 'r', repeat: { pattern: '0 8 * * *', timezone: 'UTC' } },
      'repeat.timezone: is not a field of a `pattern` rule',
    ],
    ['a rule without a key', { repeat: { every: 1_000 } }, 'repeat: needs a key'],
    [
      'a rule with a delay',
      { key: 'r', delayMs: 10, repeat: { every: 1_000 } },
      'delayMs: cannot be delayed',
    ],
    [
      'an empty pattern',
      { key: 'r', repeat: { pattern: '' } },
      'repeat.pattern: must be a cron pattern',
    ],
  ])('refuses %s, as no retry would take it', async (_case, options, message) => {
    const { runtime } = await boot(plugins([]))

    const refused = runtime.schedule(
      'todos.run',
      undefined,
      // Each case is one the types refuse, as JavaScript may send.
      { runner: 'background', ...options },
      { principal },
    )

    await expect(refused).rejects.toThrow(message)
    await expect(refused).rejects.toMatchObject({ code: 'bad_request', retryable: false })
  })

  it('takes priority 0, which BullMQ reads as none', async () => {
    const { runtime, inspect } = await boot(plugins([]))

    await runtime.schedule(
      'todos.run',
      undefined,
      { runner: 'background', key: 'plain', priority: 0 },
      { principal },
    )

    expect(await inspect('praxem').getJob('plain')).toBeDefined()
  })
})

// Bug class: a replacement lost, doubled, or taking another replacement down
// with it, when BullMQ holds a job under its id that the cancel did not take.
describe('bullmq replacements', () => {
  const arming = (n: number) => ({ actionId: 'todos.run', principal, arming: `r:replace:${n}` })

  it('clears a finished job under the id, and queues the replacement', async () => {
    const ran: string[] = []
    const { runner, inspect, consume } = await boot(plugins(ran), {
      queues: { praxem: { removeOnComplete: false } },
    })
    await consume()
    await runner.enqueue({ actionId: 'todos.run', principal }, { key: 'kept' })
    await waitFor(
      async () => (await (await inspect('praxem').getJob('kept'))?.getState()) === 'completed',
    )

    // Straight to the runner, past the runtime's cancel, as a job that
    // finished after the cancel would be.
    await runner.enqueue(arming(1), { key: 'kept' })

    await waitFor(async () => ran.length === 2)
    expect((await inspect('praxem').getJob('kept'))?.data).toMatchObject({ arming: 'r:replace:1' })
  })

  it('leaves one replacement standing when two arrive at once', async () => {
    const { runner, inspect } = await boot(plugins([]))

    const outcomes = await Promise.allSettled([
      runner.enqueue(arming(1), { key: 'raced', delayMs: 60_000 }),
      runner.enqueue(arming(2), { key: 'raced', delayMs: 60_000 }),
    ])

    expect(outcomes.some(({ status }) => status === 'fulfilled')).toBe(true)
    const standing = await inspect('praxem').getJob('raced')
    expect(['r:replace:1', 'r:replace:2']).toContain(
      standing?.data && typeof standing.data === 'object' && 'arming' in standing.data
        ? standing.data.arming
        : undefined,
    )
  })
})

// Bug class: an outage written to the log once per reconnect attempt, under a
// name that says something else broke.
describe('bullmq without Redis', () => {
  it('says once that a queue cannot reach Redis, from its worker and its queue alike', async () => {
    const events: string[] = []
    const runner = bullmq({ connection: 'redis://127.0.0.1:6399', closeTimeoutMs: 200 })
    const runtime = createRuntime({
      app: defineApp({ plugins: plugins([]) }),
      runners: { background: runner },
      defaultRunner: 'background',
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: (record) => void events.push(record.event),
    })
    const context = { runtime, log: runtime.log, signal: new AbortController().signal }
    await runner.onStart?.(context)
    const consumer = await runner.consume?.(async () => {})

    await new Promise((resolve) => setTimeout(resolve, 2_500))
    await consumer?.close()
    await runner.onStop?.(context)

    // One line per queue, not one per reconnect attempt.
    expect(events.filter((event) => event === 'runner.unreachable')).toHaveLength(2)
    expect(events).not.toContain('runner.worker-error')
    // And it stops: BullMQ's own close would wait on Redis for ever.
    expect(events).toContain('runner.close-abandoned')
  }, 15_000)
})

// Bug class: an event's reaction refused by BullMQ for the shape of the key
// Praxem gives it, or sent to a queue other than the one its action names.
describe('bullmq and events', () => {
  it('queues an event’s reactions on their actions’ queues, and runs them', async () => {
    const ran: string[] = []
    const completed = defineEvent({ payload: z.object({ to: z.string() }) })
    const todos = definePlugin({
      id: 'todos',
      events: { completed },
      actions: (action) => ({
        finish: action({
          input: z.object({ to: z.string() }),
          execute: async ({ to }, ctx) => {
            await ctx.event.emit(completed, { to })
          },
        }),
      }),
    })
    const mail = definePlugin({
      id: 'mail',
      extensions: [queues({ queues: { email: {} }, default: 'email' })],
      actions: (action) => ({
        notify: action({
          input: z.object({ to: z.string() }),
          execute: ({ to }) => void ran.push(to),
        }),
      }),
      on: (plugin) => [subscribe(completed, plugin.actions.notify)],
    })
    const { runtime, inspect, consume } = await boot([todos, mail])

    // A request key, so the reaction's key is `<request>:event:1:mail.notify`.
    await runtime.invoke('todos.finish', { to: 'ana' }, { principal, requestKey: 'req-1' })

    expect((await inspect('email').getJobCounts('waiting')).waiting).toBe(1)
    await consume()
    await waitFor(async () => ran.length === 1)
    expect(ran).toEqual(['ana'])
  })
})

// Bug class: a harness that paused the queues finds jobs running anyway,
// because a flush between tests cleared a pause that lived in Redis.
describe('bullmq runner pause and resume', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300))

  it('opens its workers paused when paused before it consumes', async () => {
    const ran: string[] = []
    const { runtime, runner, consume } = await boot(plugins(ran))
    await runner.pause()

    await consume()
    await runtime.schedule('mail.send', { to: 'ana' }, { key: 'held' }, { principal })
    await settle()
    expect(ran).toEqual([])

    await runner.resume()
    await waitFor(async () => ran.length === 1)
    expect(ran).toEqual(['send:ana'])
  })

  it('pauses one queue and leaves the others working', async () => {
    const ran: string[] = []
    const { runtime, runner, consume } = await boot(plugins(ran))
    await consume()
    await runner.pause('email')

    await runtime.schedule('mail.send', { to: 'ana' }, { key: 'mail' }, { principal })
    await runtime.schedule('todos.run', undefined, { key: 'todo' }, { principal })
    await waitFor(async () => ran.includes('run'))
    await settle()
    expect(ran).toEqual(['run'])

    await runner.resume('email')
    await waitFor(async () => ran.includes('send:ana'))
  })

  it('stays paused when the pause BullMQ keeps in Redis is cleared, as a flush does', async () => {
    const ran: string[] = []
    const { runtime, runner, inspect, consume } = await boot(plugins(ran))
    await consume()
    await runner.pause()

    // BullMQ's own pause is a flag in Redis; clearing it must not resume this.
    await inspect('email').resume()
    await runtime.schedule('mail.send', { to: 'ana' }, { key: 'flushed' }, { principal })
    await settle()
    expect(ran).toEqual([])

    await runner.resume()
    await waitFor(async () => ran.length === 1)
  })

  it('resumes one queue of an all-paused runner, the rest held, before it starts', async () => {
    const ran: string[] = []
    // Both before the runner knows which queues exist.
    const { runtime, consume } = await boot(plugins(ran), {}, async (runner) => {
      await runner.pause()
      await runner.resume('email')
    })
    await consume()

    await runtime.schedule('mail.send', { to: 'ana' }, { key: 'mail' }, { principal })
    await runtime.schedule('todos.run', undefined, { key: 'todo' }, { principal })
    await waitFor(async () => ran.includes('send:ana'))
    await settle()
    expect(ran).toEqual(['send:ana'])
  })

  it('refuses at start a queue named before it, misspelt', async () => {
    await expect(
      boot(plugins([]), {}, async (runner) => {
        await runner.pause('emails')
      }),
    ).rejects.toThrow(/bullmq\(\)\.pause\("emails"\): no such queue\. This app has/)
  })

  it('names the queues it has when asked to pause one it does not', async () => {
    const { runner } = await boot(plugins([]))

    await expect(runner.pause('emails')).rejects.toThrow(
      /bullmq\(\)\.pause\("emails"\): no such queue\. This app has/,
    )
  })
})

// Bug class: "is this generation still live?" answered from a job that
// finished, or a repeating rule read as absent between its runs.
describe('bullmq runner state', () => {
  it('says whether a keyed job is queued, running, or gone', async () => {
    let release: () => void = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    let started = false
    const slow = definePlugin({
      id: 'slow',
      actions: (action) => ({
        build: action({
          execute: async () => {
            started = true
            await released
          },
        }),
      }),
    })
    const { runtime, consume } = await boot([slow])

    expect(await runtime.scheduled('build')).toBeUndefined()
    await runtime.schedule('slow.build', undefined, { key: 'build' }, { principal })
    expect(await runtime.scheduled('build')).toBe('queued')

    await consume()
    await waitFor(async () => started)
    expect(await runtime.scheduled('build')).toBe('running')

    release()
    await waitFor(async () => (await runtime.scheduled('build')) === undefined)
  })

  it('counts a repeating job as queued while its rule stands', async () => {
    const { runtime } = await boot(plugins([]))

    await runtime.schedule(
      'todos.run',
      undefined,
      { key: 'nightly', runner: 'background', repeat: { every: 60_000 } },
      { principal },
    )
    expect(await runtime.scheduled('nightly')).toBe('queued')

    await runtime.unschedule('nightly')
    expect(await runtime.scheduled('nightly')).toBeUndefined()
  })
})
