import { describe, expect, it } from 'vitest'
import { defineApp, definePlugin } from './plugin'
import type { App } from './plugin'
import { silentSink } from './logger'
import { createPraxem, memoryStorage } from './praxem'
import { defineService } from './service'

/** A service that records what it did, so ordering is assertable. */
function tracked(name: string, order: string[], value: unknown = name) {
  return defineService({
    name,
    start: () => {
      order.push(`start ${name}`)
      return value
    },
    stop: () => void order.push(`stop ${name}`),
  })
}

function runtimeFor(app: App<any, any>, order?: string[]) {
  return createPraxem({
    app,
    singleton: false,
    log: silentSink,
    ...(order
      ? { storage: { ...memoryStorage(), start: async () => void order.push('start storage') } }
      : {}),
  })
}

describe('defineService', () => {
  it('refuses to hand out a value before it has started', () => {
    const db = defineService({ name: 'prisma', start: () => ({ query: () => 'row' }) })

    // The whole point of the callable form is that the failure is here, at the
    // use, rather than an `undefined` that surfaces three frames away.
    expect(() => db()).toThrow(/Service "prisma" was used before it started/)
    expect(() => db()).toThrow(/defineApp\(\{ services \}\)/)
  })

  it('carries its declared name rather than the binding it was assigned to', () => {
    const anything = defineService({ name: 'prisma', start: () => 1 })

    expect(anything.name).toBe('prisma')
  })

  it('keeps diagnostic metadata immutable at runtime', () => {
    const db = defineService({ name: 'postgres', kind: 'database', start: () => ({}) })

    expect(Reflect.set(db, 'name', 'other')).toBe(false)
    expect(Reflect.set(db, 'kind', 'runner')).toBe(false)
    expect(db.name).toBe('postgres')
    expect(db.kind).toBe('database')
  })
})

describe('service lifecycle', () => {
  it('opens storage, then services in declaration order, then app, then plugins', async () => {
    const order: string[] = []
    const praxem = runtimeFor(
      defineApp({
        services: { db: tracked('db', order), mail: tracked('mail', order) },
        plugins: [definePlugin({ id: 'todos', onStart: () => void order.push('start plugin') })],
        onStart: () => void order.push('start app'),
      }),
      order,
    )

    await praxem.start()

    expect(order).toEqual(['start storage', 'start db', 'start mail', 'start app', 'start plugin'])
    await praxem.close()
  })

  it('lets app and plugin hooks use an already-open service', async () => {
    const db = defineService({ name: 'prisma', start: () => ({ tag: 'open' }) })
    const seen: string[] = []

    const praxem = runtimeFor(
      defineApp({
        services: { db },
        plugins: [definePlugin({ id: 'todos', onStart: () => void seen.push(db().tag) })],
        onStart: () => void seen.push(db().tag),
      }),
    )

    await praxem.start()

    // Both, because a plugin's pool being open is the entire reason services
    // start before hooks rather than alongside them.
    expect(seen).toEqual(['open', 'open'])
    await praxem.close()
  })

  it('stops services in reverse order, after the plugins that used them', async () => {
    const order: string[] = []
    const praxem = runtimeFor(
      defineApp({
        services: { db: tracked('db', order), mail: tracked('mail', order) },
        plugins: [definePlugin({ id: 'todos', onStop: () => void order.push('stop plugin') })],
        onStop: () => void order.push('stop app'),
      }),
    )

    await praxem.start()
    order.length = 0
    await praxem.close()

    expect(order).toEqual(['stop plugin', 'stop app', 'stop mail', 'stop db'])
  })

  it('closes only what opened when a later start fails, in reverse order', async () => {
    const order: string[] = []
    const praxem = runtimeFor(
      defineApp({
        services: {
          db: tracked('db', order),
          broken: defineService({
            name: 'broken',
            start: () => {
              order.push('start broken')
              throw new Error('no connection')
            },
            stop: () => void order.push('stop broken'),
          }),
          never: tracked('never', order),
        },
        plugins: [],
      }),
    )

    await expect(praxem.start()).rejects.toThrow(/no connection/)

    // `never` was not reached, and `broken` opened nothing — so releasing it
    // would be releasing a value that does not exist.
    expect(order).toEqual(['start db', 'start broken', 'stop db'])
    expect(praxem.running).toBe(false)
  })

  it('names the service in the failure', async () => {
    const praxem = runtimeFor(
      defineApp({
        services: {
          db: defineService({
            name: 'prisma',
            start: () => {
              throw new Error('ECONNREFUSED')
            },
          }),
        },
        plugins: [],
      }),
    )

    await expect(praxem.start()).rejects.toThrow(/Starting "service db" failed/)
  })

  it('keeps releasing after one service fails to stop', async () => {
    const order: string[] = []
    const praxem = runtimeFor(
      defineApp({
        services: {
          db: tracked('db', order),
          rude: defineService({
            name: 'rude',
            start: () => 1,
            stop: () => {
              throw new Error('would not close')
            },
          }),
        },
        plugins: [],
      }),
    )

    await praxem.start()
    order.length = 0
    await praxem.close()

    // A process that will not exit is worse than a connection that leaked.
    expect(order).toEqual(['stop db'])
  })

  it('opens one pool for two concurrent starts', async () => {
    let opened = 0
    const db = defineService({
      name: 'prisma',
      start: async () => {
        opened += 1
        await Promise.resolve()
        return opened
      },
    })
    const praxem = runtimeFor(defineApp({ services: { db }, plugins: [] }))

    await Promise.all([praxem.start(), praxem.start()])

    expect(opened).toBe(1)
    await praxem.close()
  })

  it('shares one open service between two runtimes in one process', async () => {
    // The case every test file creates: a module-level service, two runtimes.
    // Without counted starts the second would open a second pool, and the
    // first close() would release one the second is still using.
    const order: string[] = []
    const db = tracked('db', order)
    const app = defineApp({ services: { db }, plugins: [] })

    const web = runtimeFor(app)
    const worker = runtimeFor(app)

    await web.start()
    await worker.start()
    expect(order).toEqual(['start db'])

    await web.close()
    // Still open: the worker has not finished with it.
    expect(order).toEqual(['start db'])
    expect(db()).toBe('db')

    await worker.close()
    expect(order).toEqual(['start db', 'stop db'])
    expect(() => db()).toThrow(/was used before it started/)
  })

  it('can be started again after a failed start', async () => {
    let attempts = 0
    const db = defineService({
      name: 'flaky',
      start: () => {
        attempts += 1
        if (attempts === 1) throw new Error('cold')
        return 'warm'
      },
    })

    const first = runtimeFor(defineApp({ services: { db }, plugins: [] }))
    await expect(first.start()).rejects.toThrow(/cold/)

    // A retry has to be a real attempt, not the first rejection handed back.
    const second = runtimeFor(defineApp({ services: { db }, plugins: [] }))
    await second.start()
    expect(db()).toBe('warm')
    await second.close()
  })

  it('waits for the previous value to close before opening another', async () => {
    let finishStop!: () => void
    const stopGate = new Promise<void>((resolve) => {
      finishStop = resolve
    })
    const order: string[] = []
    const db = defineService({
      name: 'database',
      start: () => {
        order.push('start')
        return {}
      },
      stop: async () => {
        order.push('stopping')
        await stopGate
        order.push('stopped')
      },
    })
    const app = defineApp({ services: { db }, plugins: [] })
    const first = runtimeFor(app)
    const second = runtimeFor(app)

    await first.start()
    const closing = first.close()
    while (!order.includes('stopping')) await Promise.resolve()

    const restarting = second.start()
    await Promise.resolve()
    expect(order).toEqual(['start', 'stopping'])

    finishStop()
    await Promise.all([closing, restarting])
    expect(order).toEqual(['start', 'stopping', 'stopped', 'start'])
    await second.close()
  })

  it('does not replace a resource whose stop failed', async () => {
    let starts = 0
    const db = defineService({
      name: 'database',
      start: () => ({ generation: ++starts }),
      stop: () => {
        throw new Error('still open')
      },
    })
    const app = defineApp({ services: { db }, plugins: [] })
    const first = runtimeFor(app)
    const second = runtimeFor(app)

    await first.start()
    await first.close()
    await expect(second.start()).rejects.toThrow(/previous stop failed/)
    expect(starts).toBe(1)
    await second.close()
  })
})

describe('defineApp({ services })', () => {
  it('refuses one instance listed under two names', () => {
    const db = defineService({ name: 'prisma', start: () => 1 })

    expect(() => defineApp({ services: { db, database: db }, plugins: [] })).toThrow(
      /listed twice, as "db" and "database"/,
    )
  })

  it('refuses two services sharing a name', () => {
    const primary = defineService({ name: 'prisma', start: () => 1 })
    const replica = defineService({ name: 'prisma', start: () => 2 })

    expect(() => defineApp({ services: { primary, replica }, plugins: [] })).toThrow(
      /both named "prisma"/,
    )
  })

  it('is optional', async () => {
    const praxem = runtimeFor(defineApp({ plugins: [] }))

    await praxem.start()
    expect(praxem.running).toBe(true)
    await praxem.close()
  })
})
