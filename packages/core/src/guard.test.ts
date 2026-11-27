import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { definePluginExtension } from './extension'
import type { Guard } from './guard'
import { createMemoryIdempotencyStore } from './idempotency'
import type { IdempotencyStore } from './idempotency'
import type { Job, Runner } from './jobs'
import { silentSink } from './logger'
import type { Middleware } from './middleware'
import { defineApp, definePlugin } from './plugin'
import { defineResource } from './resource'
import { RuntimeError, createRuntime } from './runtime'
import type { RuntimeOptions } from './runtime'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { createHttpHandler } from './http'

const member = { orgId: 'org_1', userId: 'u_member' }
const admin = { orgId: 'org_1', userId: 'u_admin' }
const anonymous = { orgId: 'org_1' }

// Stand-ins for Seraa's CapabilityGuard and OrgAdminGuard: one reads who is
// asking, the other where they are asking from.
const signedIn: Guard = ({ principal }) => principal.userId !== undefined
const adminsOnly: Guard = async ({ principal }) => principal.userId === 'u_admin'
const uiOnly: Guard = ({ invocation }) => invocation.surface === 'ui'

const exposure = definePluginExtension({
  id: 'test.exposure',
  targets: ['plugin', 'action'],
  schema: z.object({ label: z.string() }),
  public: (value) => ({ label: value.label }),
})

function build(
  options: {
    appGuards?: Guard[]
    pluginGuards?: Guard[]
    runtime?: Partial<RuntimeOptions>
  } = {},
) {
  const ran: string[] = []
  const seen: string[] = []

  // Records which surface each invocation arrived on, from the outside.
  const surfaces: Middleware = (ctx, next) => {
    seen.push(`${ctx.invocation.id}:${ctx.invocation.surface}`)
    return next()
  }

  const billing = definePlugin({
    id: 'billing',
    guards: options.pluginGuards ?? [],
    extensions: [exposure({ label: 'Billing' })],
    resources: {
      invoice: defineResource({
        schema: z.object({ id: z.string() }),
        key: 'id',
        list: async () => ({ items: [{ id: 'inv_1' }] }),
      }),
    },
    actions: (action) => ({
      view: action({
        effect: 'read',
        output: z.string(),
        extensions: [exposure({ label: 'View' })],
        execute: () => {
          ran.push('view')
          return 'invoice'
        },
      }),
      refund: action({
        input: z.object({ amount: z.number() }),
        output: z.literal(true),
        guards: [adminsOnly],
        extensions: [exposure({ label: 'Refund' })],
        execute: () => {
          ran.push('refund')
          return true
        },
      }),
      approve: action({
        output: z.literal(true),
        guards: [uiOnly],
        execute: () => {
          ran.push('approve')
          return true
        },
      }),
      // An action the agent may call, which itself calls one it may not.
      launder: action({
        output: z.literal(true),
        execute: async (_input, ctx) => {
          await ctx.invoke('billing.approve')
          return true
        },
      }),
    }),
  })

  const app = defineApp({
    plugins: [billing],
    guards: options.appGuards ?? [],
    middleware: [surfaces],
  })
  const runtime = createRuntime({
    app,
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    log: silentSink,
    ...options.runtime,
  })
  return { runtime, ran, seen }
}

/** Counts claims, so a refusal can be shown to have taken none. */
function countingStore(): IdempotencyStore & { begun: number } {
  const store = createMemoryIdempotencyStore()
  const counting = {
    ...store,
    begun: 0,
    begin: (...args: Parameters<IdempotencyStore['begin']>) => {
      counting.begun++
      return store.begin(...args)
    },
  }
  return counting
}

describe('guards on invoke', () => {
  it('refuses before the input is validated or the action runs', async () => {
    const { runtime, ran } = build()

    // Invalid input, so a guard that ran after validation would surface as
    // `validation_failed` and tell a caller with no access what the shape is.
    await expect(
      runtime.invoke('billing.refund', { amount: 'lots' }, { principal: member }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(ran).toEqual([])

    await expect(
      runtime.invoke('billing.refund', { amount: 5 }, { principal: admin }),
    ).resolves.toMatchObject({ output: true })
    expect(ran).toEqual(['refund'])
  })

  it('refuses before a request key is claimed', async () => {
    const idempotency = countingStore()
    const { runtime } = build({ runtime: { idempotency } })

    await expect(
      runtime.invoke('billing.refund', { amount: 5 }, { principal: member, requestKey: 'k1' }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(idempotency.begun).toBe(0)

    await runtime.invoke('billing.refund', { amount: 5 }, { principal: admin, requestKey: 'k1' })
    expect(idempotency.begun).toBe(1)
  })

  it('checks app, then plugin, then action, and stops at the first refusal', async () => {
    const order: string[] = []
    const record =
      (name: string, answer: boolean): Guard =>
      () => {
        order.push(name)
        return answer
      }

    const { runtime } = build({
      appGuards: [record('app', true)],
      pluginGuards: [record('plugin', false), record('plugin-2', true)],
    })

    await expect(
      runtime.invoke('billing.refund', { amount: 5 }, { principal: admin }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(order).toEqual(['app', 'plugin'])
  })

  it("passes a guard's own refusal through, and conceals a guard's fault", async () => {
    const own: Guard = () => {
      throw new RuntimeError('forbidden', 'This action requires a legal seat.')
    }
    const broken: Guard = () => {
      throw new Error('connect ECONNREFUSED 10.0.0.4:5432')
    }

    await expect(
      build({ appGuards: [own] }).runtime.invoke('billing.view', undefined, { principal: member }),
    ).rejects.toMatchObject({ code: 'forbidden', message: 'This action requires a legal seat.' })

    const failure = await build({ appGuards: [broken] })
      .runtime.invoke('billing.view', undefined, { principal: member })
      .catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: 'action_failed' })
    expect(failure).toBeInstanceOf(RuntimeError)
    expect(String(failure instanceof Error ? failure.message : '')).not.toContain('10.0.0.4')
  })

  it('still reports an unknown action as not found', async () => {
    const { runtime } = build({ appGuards: [() => false] })
    await expect(
      runtime.invoke('billing.nope', undefined, { principal: admin }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })
})

describe('can', () => {
  it('answers with the same guards invoke checks', async () => {
    const { runtime, ran } = build({ appGuards: [signedIn] })

    expect(await runtime.can(admin, 'billing.refund')).toBe(true)
    expect(await runtime.can(member, 'billing.refund')).toBe(false)
    expect(await runtime.can(anonymous, 'billing.view')).toBe(false)
    expect(await runtime.can(admin, 'billing.nope')).toBe(false)
    // Asking runs nothing.
    expect(ran).toEqual([])
  })

  it('answers per surface', async () => {
    const { runtime } = build()
    expect(await runtime.can(member, 'billing.approve')).toBe(true)
    expect(await runtime.can(member, 'billing.approve', { surface: 'agent' })).toBe(false)
  })

  it("reads a guard's thrown refusal as no, and lets a fault propagate", async () => {
    const refuses: Guard = () => {
      throw new RuntimeError('unauthorized', 'Sign in required')
    }
    expect(await build({ appGuards: [refuses] }).runtime.can(member, 'billing.view')).toBe(false)

    const broken: Guard = () => {
      throw new Error('database down')
    }
    await expect(
      build({ appGuards: [broken] }).runtime.can(member, 'billing.view'),
    ).rejects.toBeInstanceOf(RuntimeError)
  })
})

describe('one door for UI and agent calls', () => {
  it('offers a model only the tools its guards admit as an agent', async () => {
    const { runtime } = build()

    const asMember = (await runtime.tools({ principal: member })).map((tool) => tool.id)
    expect(asMember).toEqual(['billing.view', 'billing.launder'])

    const asAdmin = (await runtime.tools({ principal: admin })).map((tool) => tool.id)
    expect(asAdmin).toEqual(['billing.view', 'billing.refund', 'billing.launder'])
  })

  it('invokes a tool as the agent surface', async () => {
    const { runtime, seen } = build()
    const [view] = await runtime.tools({ principal: member })
    await view?.call(undefined)
    expect(seen).toEqual(['billing.view:agent'])
  })

  it('carries the agent surface into nested invocations', async () => {
    const { runtime, ran } = build()
    const launder = (await runtime.tools({ principal: member })).find(
      (tool) => tool.id === 'billing.launder',
    )

    // Allowed itself, but the action it calls is UI-only, and calling it from
    // inside a tool call is still the agent calling it.
    await expect(launder?.call(undefined)).rejects.toMatchObject({ code: 'forbidden' })
    expect(ran).toEqual([])

    // The same action pressed by a person goes through.
    await runtime.invoke('billing.launder', undefined, { principal: member })
    expect(ran).toEqual(['approve'])
  })

  it('runs a job an agent scheduled as the agent', async () => {
    const jobs: Job[] = []
    const runner: Runner = {
      name: 'recording',
      enqueue: async (job) => {
        jobs.push(job)
        return `job_${jobs.length}`
      },
      consume: () => ({ close: async () => {} }),
    }
    const { runtime, ran } = build({
      runtime: { runners: { background: runner }, defaultRunner: 'background' },
    })

    await runtime.schedule(
      'billing.approve',
      undefined,
      {},
      { principal: member, surface: 'agent' },
    )
    await runtime.schedule('billing.approve', undefined, {}, { principal: member })
    expect(jobs.map((job) => job.surface)).toEqual(['agent', undefined])

    const [byAgent, byPerson] = jobs
    if (!byAgent || !byPerson) throw new Error('expected two jobs')
    await expect(runtime.runJob(byAgent, { jobId: 'job_1' })).rejects.toMatchObject({
      code: 'forbidden',
    })
    await runtime.runJob(byPerson, { jobId: 'job_2' })
    expect(ran).toEqual(['approve'])
  })
})

describe('discovery is filtered per caller', () => {
  it('lists in the manifest only what the caller may invoke', async () => {
    const { runtime } = build()
    const ids = async (principal: typeof member) =>
      (await runtime.manifest(principal)).map((entry) => entry.id)

    expect(await ids(member)).toEqual(['billing.view', 'billing.approve', 'billing.launder'])
    expect(await ids(admin)).toEqual([
      'billing.view',
      'billing.refund',
      'billing.approve',
      'billing.launder',
    ])
  })

  it('serves the filtered manifest over HTTP', async () => {
    const { runtime } = build()
    const handle = createHttpHandler(runtime, { principal: () => member })
    const response = await handle(new Request('http://test/api/actions'))
    const body: unknown = await response.json()
    expect(body).toMatchObject({
      actions: [{ id: 'billing.view' }, { id: 'billing.approve' }, { id: 'billing.launder' }],
    })
  })

  it("applies the app's and plugin's guards to list and resolve", async () => {
    const { runtime } = build({ pluginGuards: [signedIn] })

    await expect(runtime.list('invoice', {}, { principal: anonymous })).rejects.toMatchObject({
      code: 'forbidden',
    })
    await expect(runtime.list('invoice', {}, { principal: member })).resolves.toMatchObject({
      items: [{ id: 'inv_1' }],
    })
  })

  it('projects extensions only for what the caller can reach', async () => {
    const { runtime } = build()

    const asMember = await runtime.projectExtensions(member)
    expect(Object.keys(asMember.actions)).toEqual(['billing.view'])
    expect(asMember.plugins).toEqual({ billing: { 'test.exposure': { label: 'Billing' } } })

    const asAdmin = await runtime.projectExtensions(admin)
    expect(Object.keys(asAdmin.actions)).toEqual(['billing.view', 'billing.refund'])

    // Nothing in the plugin is reachable, so nothing about it is published.
    const shut = await build({ pluginGuards: [signedIn] }).runtime.projectExtensions(anonymous)
    expect(shut).toEqual({ plugins: {}, actions: {}, resources: {} })
  })
})
