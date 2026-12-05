import { RuntimeError, type Principal } from '@praxem/core'
import { afterEach, describe, expect, it } from 'vitest'
import type { Approval, Execution, Incident, Plan } from '../domain/schema'
import { createDesk } from './app'
import { createDeskDb, planTable } from './db'
import { createRemediationProvider } from './provider'

const ana: Principal = { orgId: 'acme', userId: 'ana' } // approver
const cleo: Principal = { orgId: 'acme', userId: 'cleo' } // approver
const ben: Principal = { orgId: 'acme', userId: 'ben' } // operator
const dev: Principal = { orgId: 'globex', userId: 'dev' } // approver, another tenant

const open: Array<{ close: () => Promise<void> }> = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((praxem) => praxem.close()))
})

/** A desk whose clock the test moves, and whose jobs run only once started. */
function desk() {
  let now = Date.parse('2026-11-28T12:00:00Z')
  const db = createDeskDb({ now: () => new Date(now) })
  const provider = createRemediationProvider()
  const built = createDesk({ db, provider, approvalTtlMs: 10 * 60_000 })
  open.push(built.praxem)
  const runtime = built.praxem.runtime

  const call = async <T>(
    principal: Principal,
    action: string,
    input?: unknown,
    surface: 'ui' | 'agent' = 'ui',
  ): Promise<T> => {
    const result = await runtime.invoke<T>(action, input, { principal, surface })
    return result.output
  }

  /** An incident with one plan, and a pending approval Ben asked for. */
  const pending = async () => {
    const { incident } = await call<{ incident: Incident }>(ben, 'incidents.open', {
      title: 'Checkout latency over 4s',
      severity: 'sev1',
    })
    const { plan } = await call<{ plan: Plan }>(ben, 'remediation.propose', {
      incidentId: incident.id,
      rationale: 'Shed load',
      steps: ['Drain zone b', 'Scale checkout to 12'],
    })
    const { approval } = await call<{ approval: Approval }>(ben, 'remediation.requestApproval', {
      incidentId: incident.id,
    })
    return { incident, plan, approval }
  }

  /** What a reviewer saw, as the decision names it. */
  const reviewed = (approval: Approval) => ({
    approvalId: approval.id,
    planVersionId: approval.planVersionId,
    planHash: approval.planHash,
    expectedVersion: approval.version,
  })

  const execution = (approvalId: string) => db.executions.get(approvalId)

  return {
    ...built,
    call,
    pending,
    reviewed,
    execution,
    advance: (ms: number) => void (now += ms),
    startJobs: () => built.praxem.startCombined(),
  }
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
    return 'ok'
  } catch (error) {
    if (error instanceof RuntimeError) return error.code
    throw error
  }
}

async function eventually<T>(read: () => T | undefined, ms = 2000): Promise<T> {
  const until = Date.now() + ms
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > until) throw new Error('Timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function eventuallyAsync<T>(read: () => Promise<T | undefined>, ms = 2000): Promise<T> {
  const until = Date.now() + ms
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() > until) throw new Error('Timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const finished = (execution: Execution | undefined) =>
  execution && execution.status !== 'running' ? execution : undefined

describe('who may decide', () => {
  it('never offers the decision to the agent, and refuses it on the agent surface', async () => {
    const { praxem, call, pending, reviewed } = desk()
    const tools = await praxem.runtime.tools({ principal: ana })
    const ids = tools.map((tool) => tool.id)

    expect(ids).toContain('remediation.propose')
    expect(ids).toContain('remediation.requestApproval')
    expect(ids).not.toContain('remediation.decide')
    expect(ids).not.toContain('remediation.revoke')
    expect(ids).not.toContain('remediation.execute')

    // Even routed straight at the runtime, as the agent, with an approver's identity.
    const { approval } = await pending()
    expect(
      await codeOf(
        call(ana, 'remediation.decide', { ...reviewed(approval), decision: 'approved' }, 'agent'),
      ),
    ).toBe('forbidden')
  })

  it('refuses an operator, and the person who asked', async () => {
    const { call, pending, reviewed } = desk()
    const { approval } = await pending()
    const decide = { ...reviewed(approval), decision: 'approved' }

    expect(await codeOf(call(ben, 'remediation.decide', decide))).toBe('forbidden')

    // Ana asks for the next one herself, so she cannot also give it.
    const { approval: own } = await call<{ approval: Approval }>(ana, 'remediation.propose', {
      incidentId: approval.incidentId,
      rationale: 'Roll back',
      steps: ['Roll back checkout'],
    }).then(() =>
      call<{ approval: Approval }>(ana, 'remediation.requestApproval', {
        incidentId: approval.incidentId,
      }),
    )
    expect(
      await codeOf(call(ana, 'remediation.decide', { ...reviewed(own), decision: 'approved' })),
    ).toBe('forbidden')
  })
})

describe('deciding', () => {
  it('lets exactly one of two approvers deciding at once win', async () => {
    const { call, pending, reviewed } = desk()
    const { approval } = await pending()
    const decide = (who: Principal) =>
      codeOf(call(who, 'remediation.decide', { ...reviewed(approval), decision: 'approved' }))

    const outcomes = await Promise.all([decide(ana), decide(cleo)])
    expect(outcomes.sort()).toEqual(['conflict', 'ok'])

    // Nor can the loser win by reviewing again: once decided, it stays decided.
    const [decided] = await call<Approval[]>(cleo, 'remediation.approvals', {
      incidentId: approval.incidentId,
    })
    if (!decided) throw new Error('The approval disappeared')
    expect(
      await codeOf(
        call(cleo, 'remediation.decide', { ...reviewed(decided), decision: 'rejected' }),
      ),
    ).toBe('conflict')
  })

  it('refuses a decision once another plan is current, however that plan arrived', async () => {
    const { call, pending, reviewed, db } = desk()
    const { approval, incident } = await pending()
    // Straight into the table, as a second process or an import would: nothing
    // marked the approval superseded, so only the decision's own check stands.
    await planTable(db, 'acme').create({
      incidentId: incident.id,
      rationale: 'From elsewhere',
      steps: ['Something else'],
      proposedBy: 'import',
    })

    expect(
      await codeOf(
        call(ana, 'remediation.decide', { ...reviewed(approval), decision: 'approved' }),
      ),
    ).toBe('conflict')
  })

  it('refuses a decision about a plan that has since been replaced', async () => {
    const { call, pending, reviewed } = desk()
    const { approval, incident } = await pending()
    const sawBefore = reviewed(approval)

    await call(ben, 'remediation.propose', {
      incidentId: incident.id,
      rationale: 'Roll back instead',
      steps: ['Roll back checkout'],
    })

    expect(
      await codeOf(call(ana, 'remediation.decide', { ...sawBefore, decision: 'approved' })),
    ).toBe('conflict')
    const [current] = await call<Approval[]>(ana, 'remediation.approvals', {
      incidentId: incident.id,
    })
    expect(current?.status).toBe('superseded')
  })

  it('refuses a decision naming anything but what the approval is for', async () => {
    const { call, pending, reviewed } = desk()
    const { approval } = await pending()
    const decide = (changes: object) =>
      codeOf(
        call(ana, 'remediation.decide', {
          ...reviewed(approval),
          ...changes,
          decision: 'approved',
        }),
      )

    expect(await decide({ planHash: 'f00d' })).toBe('conflict')
    expect(await decide({ expectedVersion: approval.version - 1 })).toBe('conflict')
    expect(await decide({})).toBe('ok')
  })

  it('refuses a decision after the request lapsed, and shows it as expired', async () => {
    const { call, pending, reviewed, advance } = desk()
    const { approval } = await pending()
    advance(10 * 60_000 + 1)

    expect(
      await codeOf(
        call(ana, 'remediation.decide', { ...reviewed(approval), decision: 'approved' }),
      ),
    ).toBe('conflict')
    const [lapsed] = await call<Approval[]>(ana, 'remediation.approvals', {
      incidentId: approval.incidentId,
    })
    expect(lapsed?.status).toBe('expired')
  })
})

describe('another organization', () => {
  it('cannot see, list or decide anything of this one', async () => {
    const { call, pending, reviewed } = desk()
    const { approval, incident } = await pending()

    expect(await call<Incident[]>(dev, 'incidents.list')).toEqual([])
    expect(await call(dev, 'remediation.approvals', { incidentId: incident.id })).toEqual([])
    expect(
      await codeOf(
        call(dev, 'remediation.decide', { ...reviewed(approval), decision: 'approved' }),
      ),
    ).toBe('not_found')
    expect(
      await codeOf(call(dev, 'remediation.requestApproval', { incidentId: incident.id })),
    ).toBe('bad_request')
  })
})

describe('carrying out an approval', () => {
  it('runs every step once the approval is given, and not before', async () => {
    const { call, pending, reviewed, execution, provider, startJobs } = desk()
    const { approval } = await pending()
    await call(ana, 'remediation.decide', { ...reviewed(approval), decision: 'approved' })
    expect(provider.applied).toEqual([])

    await startJobs()
    const done = await eventually(() => finished(execution(approval.id)))
    expect(done.status).toBe('succeeded')
    expect(provider.applied).toEqual(['Drain zone b', 'Scale checkout to 12'])
  })

  it('refuses to carry out a plan replaced after it was approved', async () => {
    const { call, pending, reviewed, execution, provider, startJobs } = desk()
    const { approval, incident } = await pending()
    await call(ana, 'remediation.decide', { ...reviewed(approval), decision: 'approved' })
    // Approved, queued, not yet run: and now a different plan is current.
    await call(ben, 'remediation.propose', {
      incidentId: incident.id,
      rationale: 'Roll back',
      steps: ['Roll back checkout'],
    })

    await startJobs()
    const done = await eventually(() => finished(execution(approval.id)))
    expect(done.status).toBe('refused')
    expect(provider.applied).toEqual([])
  })

  it('refuses to carry out an approval revoked before it ran', async () => {
    const { call, pending, reviewed, execution, provider, startJobs } = desk()
    const { approval } = await pending()
    const { approval: approved } = await call<{ approval: Approval }>(ana, 'remediation.decide', {
      ...reviewed(approval),
      decision: 'approved',
    })
    await call(cleo, 'remediation.revoke', { approvalId: approved.id })

    await startJobs()
    const done = await eventually(() => finished(execution(approval.id)))
    expect(done).toMatchObject({ status: 'refused', detail: 'The approval is revoked.' })
    expect(provider.applied).toEqual([])
  })

  it('does not repeat a step whose effect landed when its answer was lost', async () => {
    const { call, pending, reviewed, execution, provider, startJobs } = desk()
    const { approval } = await pending()
    provider.failAfterApplying('Scale checkout to 12')
    await call(ana, 'remediation.decide', { ...reviewed(approval), decision: 'approved' })

    await startJobs()
    const failed = await eventually(() => finished(execution(approval.id)))
    expect(failed).toMatchObject({ status: 'failed', completedSteps: 1 })

    // Retried: it resumes at the step that failed, and that step's key finds
    // the provider's receipt rather than acting again.
    const before = provider.calls
    await call(ana, 'remediation.execute', { approvalId: approval.id })
    expect(provider.calls - before).toBe(1)
    expect(execution(approval.id)).toMatchObject({ status: 'succeeded', completedSteps: 2 })
    expect(provider.applied).toEqual(['Drain zone b', 'Scale checkout to 12'])
  })

  it('returns the first outcome to a redelivery instead of running again', async () => {
    const { call, pending, reviewed, execution, provider, startJobs } = desk()
    const { approval } = await pending()
    await call(ana, 'remediation.decide', { ...reviewed(approval), decision: 'approved' })
    await startJobs()
    await eventually(() => finished(execution(approval.id)))

    await call(ana, 'remediation.execute', { approvalId: approval.id })
    expect(provider.applied).toHaveLength(2)
  })
})

describe('the investigator', () => {
  it('proposes a plan and asks for approval as the agent, and leaves the card in the thread', async () => {
    const { call, praxem, storage } = desk()
    const { incident } = await call<{ incident: Incident }>(ben, 'incidents.open', {
      title: 'Errors after the 14:02 deploy',
      severity: 'sev2',
    })

    await praxem.threads.send({
      threadId: incident.threadId,
      principal: ben,
      message: { parts: [{ type: 'text', text: 'What should we do?' }] },
    })

    const [approval] = await eventuallyAsync(async () => {
      const found = await call<Approval[]>(ben, 'remediation.approvals', {
        incidentId: incident.id,
      })
      return found.length > 0 ? found : undefined
    })
    expect(approval).toMatchObject({ status: 'pending', requestedBy: 'ben' })

    // The card in the conversation names the record, and nothing else.
    const log = JSON.stringify(await storage.threads.readFrom(incident.threadId))
    expect(log).toContain('remediation.review')
    expect(log).toContain(approval?.id)

    // And the agent said why it stopped there.
    const transcript = await praxem.runtime.transcript(incident.threadId)
    expect(transcript.at(-1)?.text).toContain('cannot approve')
  })
})
