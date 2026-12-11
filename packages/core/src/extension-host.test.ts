import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { definePluginExtension } from './extension'
import type { ExtensionHost } from './extension'
import { silentSink } from './logger'
import type { Middleware } from './middleware'
import { createPraxem } from './praxem'
import type { Praxem } from './praxem'
import { defineApp, definePlugin } from './plugin'
import type { Guard } from './guard'

const principal = { orgId: 'org_1', userId: 'u1' }

// Shaped like Seraa's: which surfaces an action is offered on, read by a guard
// the host contributes rather than by every plugin remembering to check.
const exposure = definePluginExtension({
  id: 'seraa.exposure',
  targets: ['action'],
  schema: z.object({ surfaces: z.array(z.enum(['ui', 'agent', 'mcp'])) }),
  requiresHost: true,
})

const audit = definePluginExtension({ id: 'acme.audit', schema: z.object({}) })
const watch = definePluginExtension({ id: 'acme.watch', schema: z.object({}) })

const exposed: Guard = ({ action, invocation }) =>
  action === undefined || (exposure.get(action)?.surfaces.includes(invocation.surface) ?? false)

function build(
  hosts: ExtensionHost[],
  options: { order?: string[]; middleware?: Middleware[]; appGuards?: Guard[] } = {},
) {
  const order = options.order ?? []
  const plugin = definePlugin({
    id: 'mail',
    extensions: [audit({}), watch({})],
    onStart: () => void order.push('start plugin'),
    onStop: () => void order.push('stop plugin'),
    actions: (action) => ({
      send: action({
        output: z.literal(true),
        extensions: [exposure({ surfaces: ['ui'] })],
        execute: () => {
          order.push('send')
          return true
        },
      }),
      draft: action({
        output: z.literal(true),
        extensions: [exposure({ surfaces: ['ui', 'agent'] })],
        execute: () => true,
      }),
    }),
  })
  const app = defineApp({
    plugins: [plugin],
    guards: options.appGuards ?? [],
    middleware: [
      (_ctx, next) => {
        order.push('app')
        return next()
      },
    ],
  })
  return createPraxem({
    app,
    log: silentSink,
    singleton: false,
    extensionHosts: hosts,
    ...(options.middleware ? { middleware: options.middleware } : {}),
  })
}

const recording =
  (order: string[], name: string): Middleware =>
  (_ctx, next) => {
    order.push(name)
    return next()
  }

/** Start in a role, let it settle, close. Deterministic, as in roles.test.ts. */
async function runBriefly(praxem: Praxem, verb: 'start' | 'work'): Promise<void> {
  if (verb === 'start') {
    await praxem.start()
  } else {
    const running = praxem.work({ signals: [], signal: new AbortController().signal })
    while (!praxem.running) await new Promise((resolve) => setTimeout(resolve, 1))
    await praxem.close()
    await running
    return
  }
  await praxem.close()
}

describe('extension host guards', () => {
  it('refuses through the same guards invoke, can and tools use', async () => {
    const praxem = build([{ extension: exposure, guards: [exposed] }])
    const { runtime } = praxem

    await expect(
      runtime.invoke('mail.send', undefined, { principal, surface: 'agent' }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    await expect(runtime.invoke('mail.send', undefined, { principal })).resolves.toMatchObject({
      output: true,
    })

    expect(await runtime.can(principal, 'mail.send', { surface: 'agent' })).toBe(false)
    expect((await runtime.tools({ principal })).map((tool) => tool.id)).toEqual(['mail.draft'])
  })

  it('cannot grant what an app guard refused', async () => {
    const admitsAll: Guard = () => true
    const { runtime } = build([{ extension: exposure, guards: [admitsAll] }], {
      appGuards: [() => false],
    })
    await expect(runtime.invoke('mail.draft', undefined, { principal })).rejects.toMatchObject({
      code: 'forbidden',
    })
  })
})

describe('extension host middleware', () => {
  it('wraps inside the deployment and outside the app', async () => {
    const order: string[] = []
    const { runtime } = build(
      [{ extension: exposure }, { extension: audit, middleware: [recording(order, 'audit')] }],
      { order, middleware: [recording(order, 'deployment')] },
    )

    await runtime.invoke('mail.send', undefined, { principal })
    expect(order).toEqual(['deployment', 'audit', 'app', 'send'])
  })

  it('orders hosts by extension id, not by how they were listed', async () => {
    const orders = await Promise.all(
      [false, true].map(async (reversed) => {
        const order: string[] = []
        const hosts: ExtensionHost[] = [
          { extension: exposure },
          { extension: watch, middleware: [recording(order, 'watch')] },
          { extension: audit, middleware: [recording(order, 'audit')] },
        ]
        const { runtime } = build(reversed ? hosts.reverse() : hosts, { order })
        await runtime.invoke('mail.send', undefined, { principal })
        return order
      }),
    )
    expect(orders[0]).toEqual(['audit', 'watch', 'app', 'send'])
    expect(orders[1]).toEqual(orders[0])
  })
})

describe('extension host lifecycle', () => {
  it('starts after the plugins and stops before them', async () => {
    const order: string[] = []
    const praxem = build(
      [
        { extension: exposure },
        {
          extension: watch,
          onStart: () => void order.push('start watcher'),
          onStop: () => void order.push('stop watcher'),
        },
      ],
      { order },
    )

    await runBriefly(praxem, 'start')
    expect(order).toEqual(['start plugin', 'start watcher', 'stop watcher', 'stop plugin'])
  })

  it('runs hooks only in the roles a host names', async () => {
    const started: string[] = []
    const host = (): ExtensionHost[] => [
      { extension: exposure },
      {
        extension: watch,
        roles: ['worker', 'combined'],
        onStart: () => void started.push('watcher'),
      },
    ]

    await runBriefly(build(host()), 'start')
    expect(started).toEqual([])

    await runBriefly(build(host()), 'work')
    expect(started).toEqual(['watcher'])
  })

  it('rolls back the plugins when a host fails to start', async () => {
    const order: string[] = []
    const praxem = build(
      [
        { extension: exposure },
        {
          extension: watch,
          onStart: () => {
            throw new Error('watch subscription refused')
          },
        },
      ],
      { order },
    )

    await expect(praxem.start()).rejects.toThrow('watch subscription refused')
    expect(order).toEqual(['start plugin', 'stop plugin'])
  })
})
