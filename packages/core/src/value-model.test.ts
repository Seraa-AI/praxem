import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { createMemoryIdempotencyStore } from './idempotency'
import type { Job, Runner } from './jobs'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime, RuntimeError } from './runtime'
import { resourceStore } from './store'

const principal = { orgId: 'acme', userId: 'ana' }

/** Stands in for a Prisma `Decimal`: a class whose `toJSON` hides it from `JSON.stringify`. */
class Decimal {
  constructor(readonly digits: string) {}
  toJSON() {
    return this.digits
  }
}

const Invoice = z.object({ id: z.string(), total: z.unknown() })
type Invoice = z.infer<typeof Invoice>

function setup() {
  const runs: unknown[] = []
  const invoices = new Map<string, Invoice>()
  let returned: unknown = null
  const app = defineApp({
    plugins: [
      definePlugin({
        id: 'billing',
        store: () => () => ({
          invoices: resourceStore(
            'invoice',
            {
              get: async (id: string) => invoices.get(id) ?? null,
              list: async () => [...invoices.values()],
              // What an ORM does: the column comes back as its own number type.
              create: async ({ digits, decimal }: { digits: string; decimal: boolean }) => {
                const total = decimal ? new Decimal(digits) : digits
                const invoice = { id: `i${invoices.size + 1}`, total }
                invoices.set(invoice.id, invoice)
                return invoice
              },
            },
            { serves: Invoice },
          ),
        }),
        actions: (action) => ({
          schedule: action({
            input: z.object({ dueDate: z.date(), amount: z.bigint(), note: z.string().optional() }),
            execute: (input) => {
              runs.push(input)
              return { ...input, createdAt: new Date(0) }
            },
          }),
          echo: action({
            execute: (input: unknown) => {
              runs.push(input)
              return returned
            },
          }),
          peek: action({ effect: 'read', execute: () => returned }),
          bill: action({
            input: z.object({ digits: z.string(), decimal: z.boolean() }),
            execute: (input, ctx) => ctx.store.invoices.create(input),
          }),
        }),
      }),
    ],
  })
  const jobs: Job[] = []
  const queue: Runner = {
    name: 'recording',
    enqueue: async (job) => `job_${jobs.push(job)}`,
    consume: () => ({ close: async () => {} }),
  }
  const runtime = createRuntime({
    app,
    runners: { queue },
    defaultRunner: 'queue',
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    idempotency: createMemoryIdempotencyStore(),
    log: silentSink,
  })
  return {
    runtime,
    runs,
    jobs,
    invoices,
    returns: (value: unknown) => {
      returned = value
    },
  }
}

async function refusal(promise: Promise<unknown>): Promise<RuntimeError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  if (error instanceof RuntimeError) return error
  throw new Error(`expected a RuntimeError, got ${String(error)}`)
}

describe('values on a local call', () => {
  it('carries Date and bigint in and out, as the wire will', async () => {
    const { runtime } = setup()
    const { output } = await runtime.invoke(
      'billing.schedule',
      { dueDate: new Date(5), amount: 9_007_199_254_740_993n },
      { principal },
    )
    expect(output).toEqual({
      dueDate: new Date(5),
      amount: 9_007_199_254_740_993n,
      createdAt: new Date(0),
    })
  })

  it('refuses an input the wire could not carry, naming where', async () => {
    const { runtime, runs } = setup()
    const error = await refusal(
      runtime.invoke('billing.echo', { total: new Decimal('1.50') }, { principal }),
    )
    expect(error.code).toBe('validation_failed')
    expect(error.message).toBe(
      'Input to "billing.echo": Unsupported value at total: Decimal instance',
    )
    expect(runs).toHaveLength(0)
  })

  it('refuses such an input when it is scheduled, before it is queued', async () => {
    const { runtime, jobs } = setup()
    const error = await refusal(runtime.schedule('billing.echo', { rate: NaN }, {}, { principal }))
    expect(error.code).toBe('validation_failed')
    expect(error.message).toBe(
      'Input to "billing.echo": Unsupported value at rate: non-finite number NaN',
    )
    expect(jobs).toEqual([])

    await runtime.schedule('billing.echo', { rate: 1 }, {}, { principal })
    expect(jobs.map((job) => job.input)).toEqual([{ rate: 1 }])
  })

  it('refuses such an input before claiming its request key', async () => {
    const { runtime } = setup()
    const error = await refusal(
      runtime.invoke('billing.echo', { rate: NaN }, { principal, requestKey: 'k' }),
    )
    expect(error.message).toMatch(/Unsupported value at rate: non-finite number NaN/)
  })

  it('refuses a read output the wire could not carry', async () => {
    const { runtime, returns } = setup()
    returns({ byId: new Map() })
    const error = await refusal(runtime.invoke('billing.peek', undefined, { principal }))
    expect(error.message).toBe(
      'Output from "billing.peek": Unsupported value at byId: Map instance',
    )
  })

  it('refuses a mutation output before its outcome is stored, so a retry runs again', async () => {
    const { runtime, runs, returns } = setup()
    returns({ total: new Decimal('2.00') })
    const call = () => runtime.invoke('billing.echo', { n: 1 }, { principal, requestKey: 'k' })
    expect((await refusal(call())).message).toMatch(/Output from "billing.echo"/)

    returns({ total: '2.00' })
    expect((await call()).output).toEqual({ total: '2.00' })
    expect(runs).toHaveLength(2)
  })

  it('refuses a record a store write hands back', async () => {
    const { runtime } = setup()
    await runtime.invoke('billing.bill', { digits: '3.00', decimal: false }, { principal })

    // A server bug, so the caller hears only that it failed; the log has why.
    const error = await refusal(
      runtime.invoke('billing.bill', { digits: '3.00', decimal: true }, { principal }),
    )
    expect(error.code).toBe('action_failed')
    expect(String(error.cause)).toMatch(
      /A "invoice" record cannot be sent to clients\. Unsupported value at total: Decimal instance/,
    )
  })
})

describe('request keys and the value model', () => {
  it('treats a Date and its ISO string as different requests', async () => {
    const { runtime } = setup()
    await runtime.invoke('billing.echo', { at: new Date(0) }, { principal, requestKey: 'k' })
    const error = await refusal(
      runtime.invoke(
        'billing.echo',
        { at: '1970-01-01T00:00:00.000Z' },
        { principal, requestKey: 'k' },
      ),
    )
    expect(error.code).toBe('conflict')
  })

  it('treats an undefined member as absent, so the retry replays', async () => {
    const { runtime, runs } = setup()
    await runtime.invoke('billing.echo', { note: undefined }, { principal, requestKey: 'k' })
    await runtime.invoke('billing.echo', {}, { principal, requestKey: 'k' })
    expect(runs).toHaveLength(1)
  })
})
