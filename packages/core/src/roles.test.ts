import { describe, expect, it } from 'vitest'
import { defineApp, definePlugin } from './plugin'
import type { App } from './plugin'
import { silentSink } from './logger'
import { createPraxem, memoryStorage } from './praxem'
import type { Praxem } from './praxem'
import { defineRunner, inlineRunner, runJobOptions } from './jobs'
import type { Job, RunJob, Runner } from './jobs'
import { defineService } from './service'

const principal = { orgId: 'org_1', userId: 'u1' }

/** A runner that records both sides, so a role's effect on each is visible. */
function recordingRunner(order: string[]): Runner & { jobs: Job[] } {
  const jobs: Job[] = []
  return {
    name: 'recording',
    jobs,
    onStart: () => void order.push('start runner'),
    onStop: () => void order.push('stop runner'),
    enqueue: async (job) => {
      jobs.push(job)
      return 'job_1'
    },
    consume: (run) => {
      order.push('consume')
      void run
      return { close: async () => void order.push('stop consumer') }
    },
  }
}

function runtimeFor(app: App<any, any>) {
  return createPraxem({ app, singleton: false, log: silentSink, storage: memoryStorage() })
}

/**
 * Enter a long-running role, let it finish starting, then shut it down.
 *
 * Deterministic on purpose. An `AbortSignal` that fires on a microtask races
 * startup: the lifecycle checks for an abort after every hook, so the consumer
 * may or may not have been reached before the rollback begins, and a test built
 * on that would pass or fail on scheduling.
 */
async function runBriefly(praxem: Praxem, verb: 'run' | 'work'): Promise<void> {
  // `signals: []` keeps the test off the process's real signal handlers, and
  // the never-aborted signal satisfies run()'s refusal to start with no way to
  // be stopped.
  const running = praxem[verb]({ signals: [], signal: new AbortController().signal })
  while (!praxem.running) await new Promise((resolve) => setTimeout(resolve, 1))
  await praxem.close()
  await running
}

describe('Process roles', () => {
  it('does not consume under start()', async () => {
    const order: string[] = []
    const praxem = runtimeFor(
      defineApp({ plugins: [], runners: { background: recordingRunner(order) } }),
    )

    await praxem.start()

    // The split web process: the queue is open so it can enqueue, and nothing
    // is taking work off it.
    expect(order).toEqual(['start runner'])
    expect(praxem.role).toBe('server')
    await praxem.close()
  })

  it('consumes under run() and under work()', async () => {
    for (const [verb, expected] of [
      ['run', 'combined'],
      ['work', 'worker'],
    ] as const) {
      const order: string[] = []
      const praxem = runtimeFor(
        defineApp({ plugins: [], runners: { background: recordingRunner(order) } }),
      )

      await runBriefly(praxem, verb)

      expect(order).toEqual(['start runner', 'consume', 'stop consumer', 'stop runner'])
      expect(praxem.role).toBe(expected)
    }
  })

  it('starts a combined embedded host without owning its process loop', async () => {
    const order: string[] = []
    const praxem = runtimeFor(
      defineApp({ plugins: [], runners: { background: recordingRunner(order) } }),
    )

    await praxem.startCombined()

    expect(praxem.role).toBe('combined')
    expect(order).toEqual(['start runner', 'consume'])
    await praxem.close()
    expect(order).toEqual(['start runner', 'consume', 'stop consumer', 'stop runner'])
  })

  it('mounts an embedded host without exposing lifecycle wiring', async () => {
    const order: string[] = []
    const praxem = runtimeFor(
      defineApp({ plugins: [], runners: { background: recordingRunner(order) } }),
    )
    const host = { fetch: async () => new Response('ok') }

    await expect(praxem.mount(host, { signals: [] })).resolves.toBe(host)
    expect(praxem.role).toBe('combined')
    expect(order).toEqual(['start runner', 'consume'])
    await praxem.close()
  })

  it('rejects a failed mount with the startup error itself', async () => {
    // Startup rolls back through close(), which detaches mount's signal
    // handlers before mount's own catch runs. A Redis that cannot be reached
    // must surface as that, not as a TypeError from the second detach.
    const praxem = runtimeFor(
      defineApp({
        plugins: [],
        runners: {
          background: {
            ...recordingRunner([]),
            onStart: () => {
              throw new Error('connect ECONNREFUSED 127.0.0.1:6379')
            },
          },
        },
      }),
    )

    await expect(praxem.mount({ tag: 'host' }, { signals: [] })).rejects.toThrow(/ECONNREFUSED/)
  })

  it('rejects a second entry point that asks one runtime to change roles', async () => {
    const praxem = runtimeFor(defineApp({ plugins: [], runners: { background: inlineRunner() } }))

    await praxem.start()
    await expect(praxem.startCombined()).rejects.toThrow(/already started as server/)
    await praxem.close()
  })

  it('reports no role until an entry point opens it', async () => {
    const praxem = runtimeFor(defineApp({ plugins: [] }))

    expect(praxem.role).toBeUndefined()
    await praxem.start()
    expect(praxem.role).toBe('server')
    await praxem.close()
  })

  it('starts the consumer last and stops it first', async () => {
    const order: string[] = []
    const praxem = runtimeFor(
      defineApp({
        services: {
          db: defineService({
            name: 'db',
            start: () => void order.push('start service'),
            stop: () => void order.push('stop service'),
          }),
        },
        plugins: [
          definePlugin({
            id: 'notes',
            onStart: () => void order.push('start plugin'),
            onStop: () => void order.push('stop plugin'),
          }),
        ],
        runners: { background: recordingRunner(order) },
      }),
    )

    await runBriefly(praxem, 'work')

    expect(order).toEqual([
      'start service',
      'start runner',
      'start plugin',
      // Last in: a job taken in the first millisecond meets an application that
      // is fully open.
      'consume',
      // First out: this process stops accepting work before anything the work
      // needs is released.
      'stop consumer',
      'stop plugin',
      'stop runner',
      'stop service',
    ])
  })

  it('runs a consumed job through the same runtime a request uses', async () => {
    const ran: string[] = []
    const queue = inlineRunner()
    const praxem = runtimeFor(
      defineApp({
        plugins: [
          definePlugin({
            id: 'notes',
            actions: (action) => ({
              touch: action({ execute: async () => void ran.push('executed') }),
            }),
          }),
        ],
        runners: { background: queue },
      }),
    )

    // work() rather than start(), because a job only runs where something
    // consumes — which is the whole distinction the roles name.
    const running = praxem.work({ signals: [], signal: new AbortController().signal })
    await praxem.runtime.schedule('notes.touch', {}, {}, { principal })
    // Until it has run, with a deadline, rather than a fixed sleep that a busy
    // event loop under parallel test load can outlast.
    const deadline = Date.now() + 2_000
    while (ran.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1))
    }

    expect(ran).toEqual(['executed'])
    await praxem.close()
    await running
  })

  it('leaves a scheduled job unrun when nothing consumes', async () => {
    const ran: string[] = []
    const praxem = runtimeFor(
      defineApp({
        plugins: [
          definePlugin({
            id: 'notes',
            actions: (action) => ({
              touch: action({ execute: async () => void ran.push('executed') }),
            }),
          }),
        ],
        runners: { background: inlineRunner() },
      }),
    )

    await praxem.start()
    await praxem.runtime.schedule('notes.touch', {}, {}, { principal })
    await new Promise((resolve) => setTimeout(resolve, 10))

    // A server-role process enqueues and waits for a worker. If this ran, the
    // role would mean nothing.
    expect(ran).toEqual([])
    await praxem.close()
  })
})

describe('inlineRunner', () => {
  it('holds a job whose timer fired before anything was consuming', async () => {
    const queue = inlineRunner()
    const ran: string[] = []

    await queue.enqueue({ actionId: 'notes.touch', principal }, {})
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(ran).toEqual([])

    // One process owns both sides here, so the only way to reach this is an
    // ordering accident — and a job silently discarded is the worst possible
    // way to find out about one.
    queue.consume?.(async (job) => void ran.push(job.actionId))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(ran).toEqual(['notes.touch'])
  })
})

describe('defineRunner', () => {
  it('threads the opened value into enqueue and consume', async () => {
    const events: string[] = []
    const runner = defineRunner({
      name: 'bullmq:test',
      start: () => ({ id: 'connection' }),
      enqueue: async (queue, job) => {
        events.push(`enqueue ${job.actionId} on ${queue.id}`)
        return 'job_1'
      },
      consume: (queue, run) => {
        events.push(`consume on ${queue.id}`)
        void run
        return { close: async () => void events.push('close consumer') }
      },
      stop: (queue) => void events.push(`stop ${queue.id}`),
    })

    const praxem = runtimeFor(defineApp({ plugins: [], runners: { background: runner } }))
    await runBriefly(praxem, 'work')

    expect(events).toEqual(['consume on connection', 'close consumer', 'stop connection'])
  })

  it('refuses to enqueue before the queue has opened', async () => {
    const runner = defineRunner({
      name: 'bullmq:test',
      start: () => ({ id: 'connection' }),
      enqueue: async () => 'job_1',
    })

    // Naming the queue, because "cannot read property of undefined" three
    // frames into a driver is not a diagnosis.
    await expect(runner.enqueue({ actionId: 'notes.touch', principal }, {})).rejects.toThrow(
      /Service "bullmq:test" was used before it started/,
    )
  })

  it('is enqueue-only when the driver declares no consume', async () => {
    const runner = defineRunner({
      name: 'enqueue-only',
      start: () => ({}),
      enqueue: async () => 'job_1',
    })

    expect(runner.consume).toBeUndefined()

    // And a consuming role over an enqueue-only queue is not an error: the
    // consumer for this queue is a different system.
    const praxem = runtimeFor(defineApp({ plugins: [], runners: { background: runner } }))
    await runBriefly(praxem, 'work')
    expect(praxem.role).toBe('worker')
  })
})

describe('Several runners in one app', () => {
  /** A runner that records what it was asked to carry. */
  function namedRunner(order: string[], className: string): Runner {
    return {
      name: className,
      kind: 'runner',
      onStart: () => void order.push(`start ${className}`),
      onStop: () => void order.push(`stop ${className}`),
      enqueue: async (job) => {
        order.push(`${className} <- ${job.actionId}`)
        return `${className}_1`
      },
      consume: () => {
        order.push(`consume ${className}`)
        return { close: async () => void order.push(`stop consumer ${className}`) }
      },
    }
  }

  function twoRunnerApp(order: string[], defaultRunner?: string) {
    return defineApp({
      plugins: [
        definePlugin({
          id: 'notes',
          actions: (action) => ({ touch: action({ execute: async () => undefined }) }),
        }),
      ],
      runners: {
        background: namedRunner(order, 'background'),
        durable: namedRunner(order, 'durable'),
      },
      ...(defaultRunner ? { defaultRunner } : {}),
    })
  }

  it('routes a schedule to the execution class it named', async () => {
    const order: string[] = []
    const praxem = runtimeFor(twoRunnerApp(order, 'background'))
    await praxem.start()

    await praxem.runtime.schedule('notes.touch', {}, { runner: 'durable' }, { principal })
    await praxem.runtime.schedule('notes.touch', {}, {}, { principal })

    // A class, not a vendor: the plugin says what kind of execution the work
    // needs, and the app decides which product answers.
    expect(order).toContain('durable <- notes.touch')
    expect(order).toContain('background <- notes.touch')
    await praxem.close()
  })

  it('opens and consumes from every runner', async () => {
    const order: string[] = []
    const praxem = runtimeFor(twoRunnerApp(order, 'background'))

    await runBriefly(praxem, 'work')

    expect(order.filter((entry) => entry.startsWith('start'))).toEqual([
      'start background',
      'start durable',
    ])
    expect(order.filter((entry) => entry.startsWith('consume'))).toEqual([
      'consume background',
      'consume durable',
    ])
    // Every consumer stops before any runner's connection is released.
    expect(order.lastIndexOf('stop consumer durable')).toBeLessThan(order.indexOf('stop durable'))
  })

  it('lets a dedicated worker consume only its assigned execution class', async () => {
    const order: string[] = []
    const praxem = runtimeFor(twoRunnerApp(order, 'background'))
    const running = praxem.work({
      runners: ['durable'],
      signals: [],
      signal: new AbortController().signal,
    })
    while (!praxem.running) await new Promise((resolve) => setTimeout(resolve, 1))

    expect(order.filter((entry) => entry.startsWith('consume'))).toEqual(['consume durable'])
    await praxem.close()
    await running
  })

  it('rejects an unknown or enqueue-only worker assignment', async () => {
    const enqueueOnly: Runner = { enqueue: async () => 'job_1' }
    const praxem = runtimeFor(defineApp({ plugins: [], runners: { external: enqueueOnly } }))

    await expect(praxem.startCombined({ runners: ['missing'] })).rejects.toThrow(
      /Cannot consume runner "missing"/,
    )

    const another = runtimeFor(defineApp({ plugins: [], runners: { external: enqueueOnly } }))
    await expect(another.startCombined({ runners: ['external'] })).rejects.toThrow(/enqueue-only/)
  })

  it('refuses more than one runner with no default, at boot', () => {
    // Not at the call site at 3am, and not "whichever was written first" —
    // an app that gained a second runner would silently keep using the first.
    expect(() => twoRunnerApp([])).toThrow(
      /declares 2 runners \(background, durable\) and no defaultRunner/,
    )
  })

  it('refuses a default that names no runner', () => {
    expect(() => twoRunnerApp([], 'nope')).toThrow(/defaultRunner is "nope", which is not a runner/)
  })

  it('names what exists when a schedule asks for a class that does not', async () => {
    const praxem = runtimeFor(twoRunnerApp([], 'background'))
    await praxem.start()

    // From outside the types, as a name arriving over the protocol does: the
    // types refuse an undeclared runner, and this is the runtime's answer to a
    // caller they never saw.
    const options = JSON.parse('{ "runner": "realtime" }')
    await expect(
      praxem.runtime.schedule('notes.touch', {}, options, { principal }),
    ).rejects.toThrow(/on runner "realtime": this app declares background, durable/)

    await praxem.close()
  })

  it('needs no default when there is only one runner', async () => {
    const order: string[] = []
    const praxem = runtimeFor(
      defineApp({
        plugins: [
          definePlugin({
            id: 'notes',
            actions: (action) => ({ touch: action({ execute: async () => undefined }) }),
          }),
        ],
        runners: { background: namedRunner(order, 'background') },
      }),
    )

    await praxem.start()
    await praxem.runtime.schedule('notes.touch', {}, {}, { principal })

    expect(order).toContain('background <- notes.touch')
    await praxem.close()
  })
})

describe('Custom service kinds', () => {
  it('manages a kind core has never heard of', async () => {
    const order: string[] = []
    // A collaboration server for live document editing: long-lived, not a
    // database and not a runner, and the runtime needs to know nothing about
    // it beyond how to open and close it.
    const documents = defineService({
      name: 'hocuspocus',
      kind: 'documents',
      start: () => {
        order.push('start documents')
        return { connections: 0 }
      },
      stop: () => void order.push('stop documents'),
    })

    const praxem = runtimeFor(
      defineApp({
        services: {
          db: defineService({ name: 'prisma', kind: 'database', start: () => ({}) }),
          documents,
        },
        plugins: [],
      }),
    )

    await praxem.start()
    expect(documents.kind).toBe('documents')
    expect(documents().connections).toBe(0)
    expect(order).toEqual(['start documents'])

    await praxem.close()
    expect(order).toEqual(['start documents', 'stop documents'])
  })

  it('says what kind of thing failed to start', async () => {
    const praxem = runtimeFor(
      defineApp({
        services: {
          documents: defineService({
            name: 'hocuspocus',
            kind: 'documents',
            start: () => {
              throw new Error('port in use')
            },
          }),
        },
        plugins: [],
      }),
    )

    // "documents documents" is the kind and the key: an operator reading a boot
    // failure gets both what it was and what it was called.
    await expect(praxem.start()).rejects.toThrow(/Starting "documents documents" failed/)
  })

  it('defaults to a plain service kind', () => {
    expect(defineService({ name: 'anything', start: () => 1 }).kind).toBe('service')
  })

  it('marks anything defineRunner built as a runner', () => {
    expect(defineRunner({ name: 'bull', start: () => 1, enqueue: async () => 'x' }).kind).toBe(
      'runner',
    )
    expect(inlineRunner().kind).toBe('runner')
  })
})

describe('An embedded host in a split deployment', () => {
  it('mounts as a server that consumes nothing', async () => {
    const order: string[] = []
    const praxem = runtimeFor(
      defineApp({ plugins: [], runners: { background: recordingRunner(order) } }),
    )

    const host = await praxem.mount({ tag: 'tanstack' }, { role: 'server', signals: [] })

    expect(host).toEqual({ tag: 'tanstack' })
    expect(praxem.role).toBe('server')
    // The runner is open so the process can enqueue; nothing takes work off it.
    expect(order).toEqual(['start runner'])
    await praxem.close()
  })

  it('agrees with another entry point that chose the same role', async () => {
    // Both halves of a dev server touch one runtime — the plugin that attaches
    // sockets and the framework entry that mounts the handler. They must agree,
    // and before `role` existed on mount they could not: mount was always
    // combined, so pairing it with a non-consuming `start()` was a conflict the
    // runtime refused and the app could not run split at all.
    const praxem = runtimeFor(
      defineApp({ plugins: [], runners: { background: recordingRunner([]) } }),
    )

    await praxem.start()
    await praxem.mount({ tag: 'host' }, { role: 'server', signals: [] })

    expect(praxem.role).toBe('server')
    await praxem.close()
  })

  it('still refuses two entry points that disagree', async () => {
    const praxem = runtimeFor(
      defineApp({ plugins: [], runners: { background: recordingRunner([]) } }),
    )

    await praxem.start()
    await expect(praxem.mount({ tag: 'host' }, { signals: [] })).rejects.toThrow(
      /already started as server .* cannot also start as combined/,
    )
    await praxem.close()
  })
})

describe('praxem.runners', () => {
  it('is the runners the app declared, the same instances', () => {
    const background = inlineRunner()
    const praxem = runtimeFor(defineApp({ plugins: [], runners: { background } }))

    // The one a host pauses or counts must be the one the runtime schedules on.
    expect(praxem.runners.background).toBe(background)
  })
})

describe('ctx.execution.attempt', () => {
  it('says which delivery of a job this is, and is absent for a call', async () => {
    const seen: Array<number | undefined> = []
    const app = defineApp({
      plugins: [
        definePlugin({
          id: 'notes',
          actions: (action) => ({
            touch: action({ execute: (_input, ctx) => void seen.push(ctx.execution.attempt) }),
          }),
        }),
      ],
      runners: { background: inlineRunner() },
    })
    const praxem = runtimeFor(app)
    await praxem.start()

    await praxem.runtime.runJob({ actionId: 'notes.touch', principal }, { jobId: 'j1', attempt: 3 })
    await praxem.runtime.invoke('notes.touch', undefined, { principal })

    expect(seen).toEqual([3, undefined])
    await praxem.close()
  })

  it('reaches the action from a runner consumed by the process', async () => {
    const seen: Array<number | undefined> = []
    let deliver: RunJob | undefined
    const capturing: Runner = {
      enqueue: async (_job, options) => options.key ?? 'unkeyed',
      consume: (run) => {
        deliver = run
        return { close: async () => {} }
      },
    }
    const praxem = runtimeFor(
      defineApp({
        plugins: [
          definePlugin({
            id: 'notes',
            actions: (action) => ({
              touch: action({ execute: (_input, ctx) => void seen.push(ctx.execution.attempt) }),
            }),
          }),
        ],
        runners: { background: capturing },
      }),
    )
    const running = praxem.run({ signals: [], signal: new AbortController().signal })
    while (!praxem.running) await new Promise((resolve) => setTimeout(resolve, 1))

    await deliver?.({ actionId: 'notes.touch', principal }, 'j2', { attempt: 2 })

    expect(seen).toEqual([2])
    await praxem.close()
    await running
  })

  it('is 1 for a job the inline runner delivers, which never retries', async () => {
    const seen: Array<number | undefined> = []
    const praxem = runtimeFor(
      defineApp({
        plugins: [
          definePlugin({
            id: 'notes',
            actions: (action) => ({
              touch: action({ execute: (_input, ctx) => void seen.push(ctx.execution.attempt) }),
            }),
          }),
        ],
        runners: { background: inlineRunner() },
      }),
    )
    const running = praxem.run({ signals: [], signal: new AbortController().signal })
    while (!praxem.running) await new Promise((resolve) => setTimeout(resolve, 1))

    await praxem.runtime.schedule('notes.touch', undefined, { key: 'once' }, { principal })
    while (seen.length === 0) await new Promise((resolve) => setTimeout(resolve, 1))

    expect(seen).toEqual([1])
    await praxem.close()
    await running
  })
})

describe('runJobOptions', () => {
  it('passes the attempt on when the runner counts one, and leaves it out when not', () => {
    expect(runJobOptions('j', { attempt: 2 })).toEqual({ jobId: 'j', attempt: 2 })
    // Absent, not `attempt: undefined`: the action reads no attempt at all.
    expect(Object.keys(runJobOptions('j'))).toEqual(['jobId'])
    expect(Object.keys(runJobOptions('j', {}))).toEqual(['jobId'])
  })
})
