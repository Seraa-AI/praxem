import { describe, expect, it } from 'vitest'
import { actionRef, defineAction, defineApp, definePlugin } from '@praxem/core'
import { jobIdOf, keyOf } from './keys'
import { queue, queues } from './queues'
import { planQueues } from './plan'
import { bullmq } from './runner'

const noop = () => undefined

/** Mail owns an `email` queue its actions default to; `digest` asks for its own. */
function app() {
  const mail = definePlugin({
    id: 'mail',
    extensions: [
      queues({
        queues: { email: { concurrency: 2 }, digests: { concurrency: 1, attempts: 1 } },
        default: 'email',
      }),
    ],
    actions: (action) => ({
      send: action({ execute: noop }),
      digest: action({ extensions: [queue('digests')], execute: noop }),
    }),
  })
  const todos = definePlugin({ id: 'todos', actions: { run: defineAction({ execute: noop }) } })
  return { mail, todos, app: defineApp({ plugins: [mail, todos] }) }
}

// Bug class: a job routed nowhere, to two places, or to a queue nobody
// configured, found by the first job rather than at boot.
describe('planning queues', () => {
  it('routes by the app, then the action, then its plugin, then the default queue', () => {
    const { app: built, mail } = app()

    const plan = planQueues(built, {
      connection: 'redis://x',
      queues: { urgent: { actions: [mail.actions.send] } },
    })

    expect(Object.fromEntries(plan.routes)).toEqual({
      'mail.send': 'urgent',
      'mail.digest': 'digests',
      'todos.run': 'praxem',
    })
  })

  it('layers settings: package defaults, app defaults, the plugin, the app', () => {
    const plan = planQueues(app().app, {
      connection: 'redis://x',
      defaults: { attempts: 5 },
      queues: { email: { concurrency: 8 } },
    })

    expect(plan.queues.get('email')?.settings).toMatchObject({ concurrency: 8, attempts: 5 })
    expect(plan.queues.get('digests')?.settings).toMatchObject({ concurrency: 1, attempts: 1 })
    expect(plan.queues.get('praxem')?.settings).toMatchObject({ attempts: 5, maxDeferrals: 5 })
    expect(plan.consumed).toEqual(['praxem', 'email', 'digests'])
  })

  it('refuses a queue two plugins declare, unless the app settles it', () => {
    const one = definePlugin({ id: 'one', extensions: [queues({ queues: { shared: {} } })] })
    const two = definePlugin({ id: 'two', extensions: [queues({ queues: { shared: {} } })] })
    const built = defineApp({ plugins: [one, two] })

    expect(() => planQueues(built, { connection: 'redis://x' })).toThrow(
      'Queue "shared" is declared by plugins "one" and "two"',
    )
    expect(() =>
      planQueues(built, { connection: 'redis://x', queues: { shared: { concurrency: 3 } } }),
    ).not.toThrow()
  })

  it('refuses a route to a queue nothing declares', () => {
    const lost = definePlugin({
      id: 'lost',
      actions: (action) => ({ go: action({ extensions: [queue('nowhere')], execute: noop }) }),
    })

    expect(() => planQueues(defineApp({ plugins: [lost] }), { connection: 'redis://x' })).toThrow(
      '"lost.go" goes to queue "nowhere", which no plugin declares',
    )
  })

  it('refuses an action routed by the app that the app does not register, or to two queues', () => {
    const { app: built, mail } = app()
    const stranger = defineAction({ execute: noop })
    const again = actionRef('mail.send', {})

    expect(() =>
      planQueues(built, { connection: 'redis://x', queues: { a: { actions: [stranger] } } }),
    ).toThrow('is not registered in this app')
    expect(() =>
      planQueues(built, { connection: 'redis://x', queues: { a: { actions: [again] } } }),
    ).toThrow('is not registered in this app')
    expect(() =>
      planQueues(built, {
        connection: 'redis://x',
        queues: { a: { actions: [mail.actions.send] }, b: { actions: [mail.actions.send] } },
      }),
    ).toThrow('"mail.send" is routed to queues "a" and "b"')
  })

  it('refuses to consume a queue nothing declares', () => {
    expect(() => planQueues(app().app, { connection: 'redis://x', consume: ['emial'] })).toThrow(
      'bullmq({ consume }) names queue "emial"',
    )
  })
})

// Bug class: a hook or handler that silently never runs, or a job two
// handlers could claim.
describe('planning hooks', () => {
  const declared = { connection: 'redis://x', queues: { email: {} } }

  it('collects the plugins’ hooks and the app’s, for every queue they name', () => {
    const dead = () => undefined
    const hooked = definePlugin({
      id: 'hooked',
      extensions: [
        queues({ queues: { email: {} } }, { server: () => ({ email: { on: { dead } } }) }),
      ],
    })
    const plan = planQueues(defineApp({ plugins: [hooked] }), {
      connection: 'redis://x',
      queues: { email: { on: { completed: dead }, handlers: { 'legacy.ping': dead } } },
    })

    expect(plan.queues.get('email')?.on).toEqual([{ dead }, { completed: dead }])
    expect([...(plan.queues.get('email')?.handlers.keys() ?? [])]).toEqual(['legacy.ping'])
  })

  it('refuses a hook on a queue nothing declares', () => {
    expect(() =>
      planQueues(app().app, { connection: 'redis://x', queues: {}, defaultQueue: 'praxem' }),
    ).not.toThrow()
    const stray = definePlugin({
      id: 'stray',
      extensions: [queues({ default: 'email' }, { server: () => ({ emial: { on: {} } }) })],
    })
    expect(() => planQueues(defineApp({ plugins: [stray] }), declared)).toThrow(
      'Plugin "stray" hooks queue "emial", which nothing declares',
    )
  })

  it('refuses a handler named like an action, or two handlers for one name', () => {
    const { app: built } = app()
    const handler = () => undefined

    expect(() =>
      planQueues(built, {
        connection: 'redis://x',
        queues: { email: { handlers: { 'mail.send': handler } } },
      }),
    ).toThrow('handles "mail.send" on "email", which is an action\'s id')

    const owner = definePlugin({
      id: 'owner',
      extensions: [
        queues(
          { queues: { jobs: {} } },
          { server: () => ({ jobs: { handlers: { ping: handler } } }) },
        ),
      ],
    })
    expect(() =>
      planQueues(defineApp({ plugins: [owner] }), {
        connection: 'redis://x',
        queues: { jobs: { handlers: { ping: handler } } },
      }),
    ).toThrow('"ping" on queue "jobs" has two handlers')
  })
})

// Bug class: a setting that silently means something other than what was
// written, or nothing at all.
describe('reading settings', () => {
  it('keeps a default where a setting is written as undefined', () => {
    const plan = planQueues(defineApp({ plugins: [] }), {
      connection: 'redis://x',
      // An app without exactOptionalPropertyTypes may write this.
      // @ts-expect-error refused here, accepted there
      defaults: { attempts: undefined, removeOnComplete: undefined, maxDeferrals: undefined },
    })

    expect(plan.queues.get('praxem')?.settings).toMatchObject({
      attempts: 3,
      removeOnComplete: { age: 3_600, count: 1_000 },
      maxDeferrals: 5,
    })
  })

  it('uses only the app’s settings for a queue two plugins declared', () => {
    const one = definePlugin({
      id: 'one',
      extensions: [queues({ queues: { shared: { concurrency: 7 } } })],
    })
    const two = definePlugin({
      id: 'two',
      extensions: [queues({ queues: { shared: { attempts: 9 } } })],
    })

    const plan = planQueues(defineApp({ plugins: [one, two] }), {
      connection: 'redis://x',
      queues: { shared: { concurrency: 3 } },
    })

    expect(plan.queues.get('shared')?.settings).toMatchObject({ concurrency: 3, attempts: 3 })
  })

  it('refuses an unknown field inside a setting, and a queue consumed twice', () => {
    expect(() =>
      bullmq({
        connection: 'redis://x',
        // @ts-expect-error misspelt inside the object
        defaults: { removeOnComplete: { age: 60, cout: 10 } },
      }),
    ).toThrow('defaults.removeOnComplete.cout: is not a field of kept jobs')
    expect(() =>
      bullmq({
        connection: 'redis://x',
        // @ts-expect-error not a field of a limiter
        defaults: { limiter: { max: 1, duration: 1, burst: 2 } },
      }),
    ).toThrow('defaults.limiter.burst: is not a field of a limiter')
    expect(() => bullmq({ connection: 'redis://x', consume: ['a', 'a'] })).toThrow(
      'consume: names a queue twice',
    )
  })

  it('does not mistake a queue or handler named like an object’s own field for something declared', () => {
    const handler = () => undefined
    const plan = planQueues(defineApp({ plugins: [] }), {
      connection: 'redis://x',
      queues: { constructor: { handlers: { toString: handler } } },
    })

    expect(plan.queues.get('constructor')?.settings).toMatchObject({ attempts: 3 })
    expect([...(plan.queues.get('constructor')?.handlers.keys() ?? [])]).toEqual(['toString'])
  })
})

// Bug class: a declaration that boots while saying something BullMQ would
// misread, or saying nothing at all.
describe('declaring queues', () => {
  it('refuses a misspelt or out-of-range setting, where it is declared', () => {
    // The types refuse both too; a JavaScript caller, or settings read from
    // config, gets the same answer at boot.
    expect(() =>
      definePlugin({
        id: 'typo',
        // @ts-expect-error misspelt
        extensions: [queues({ queues: { q: { concurency: 2 } } })],
      }),
    ).toThrow('concurency')
    expect(() => bullmq({ connection: 'redis://x', queues: { q: { concurrency: 0 } } })).toThrow(
      'queues.q.concurrency: must be a whole number, at least 1',
    )
    expect(() =>
      // @ts-expect-error not an event a queue has
      bullmq({ connection: 'redis://x', queues: { q: { on: { finished: () => {} } } } }),
    ).toThrow('queues.q.on.finished: is not a queue event hook')
    expect(() => bullmq({ connection: 'redis://x', defaultQueue: 'a:b' })).toThrow(
      'defaultQueue: must be a queue name',
    )
    expect(() =>
      // @ts-expect-error keeps nothing it can name
      bullmq({ connection: 'redis://x', defaults: { removeOnFail: {} } }),
    ).toThrow('needs an age, a count, or both')
  })

  it('refuses a declaration that declares nothing', () => {
    expect(() =>
      definePlugin({
        id: 'empty',
        // @ts-expect-error a declaration names a queue, a default, or both
        extensions: [queues({})],
      }),
    ).toThrow('declares no queue and routes nothing')
  })
})

// Bug class: a Praxem key BullMQ refuses as a job id, or two keys sharing one.
describe('job ids', () => {
  const keys = [
    'remind-1',
    'r1:schedule:2',
    'praxem_abc:event:1:mail.notify',
    'evt_1:event:todos.completed:audit.record',
    '42',
    '-7',
    '%3A',
    '%:',
    '%I42',
    'a%25b',
  ]

  it('round-trips every key', () => {
    for (const key of keys) expect(keyOf(jobIdOf(key))).toBe(key)
  })

  it('gives every key an id of its own, that BullMQ accepts', () => {
    const ids = keys.map(jobIdOf)
    expect(new Set(ids).size).toBe(keys.length)
    for (const id of ids) {
      expect(id.includes(':')).toBe(false)
      expect(`${Number.parseInt(id, 10)}`).not.toBe(id)
    }
  })

  it('leaves a plain key as it is, so a dashboard reads it', () => {
    expect(jobIdOf('remind-1')).toBe('remind-1')
    expect(keyOf('17')).toBe('17')
  })
})
