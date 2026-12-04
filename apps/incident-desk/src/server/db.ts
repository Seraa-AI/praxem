import { createHash } from 'node:crypto'
import { errors, type ResourceStore } from '@praxem/core'
import type { Approval, Execution, Incident, Plan, Severity } from '../domain/schema'

/**
 * The application's data, in memory so the example runs with nothing installed.
 *
 * Every rule that has to hold under concurrency is enforced here, in the
 * repository, and not in the action that calls it. In memory a check and its
 * write run with no `await` between them, so nothing can interleave. In
 * Postgres the same rule is one conditional statement:
 *
 *     UPDATE approvals SET status = $1, version = version + 1, ...
 *      WHERE id = $2 AND org_id = $3 AND status = 'pending' AND version = $4
 *        AND plan_version_id = $5 AND plan_hash = $6 AND expires_at > now()
 *        AND plan_version_id = (SELECT id FROM plans WHERE incident_id = $7
 *                               ORDER BY number DESC LIMIT 1)
 *
 * and zero rows updated is the conflict. An action that read the approval,
 * checked it and then wrote would let two approvers both pass the check.
 */
export interface DeskDb {
  incidents: Map<string, Incident>
  plans: Map<string, Plan>
  approvals: Map<string, Approval>
  executions: Map<string, Execution>
  now: () => Date
  id: (prefix: string) => string
}

export function createDeskDb(options: { now?: () => Date } = {}): DeskDb {
  let counter = 0
  return {
    incidents: new Map(),
    plans: new Map(),
    approvals: new Map(),
    executions: new Map(),
    now: options.now ?? (() => new Date()),
    id: (prefix) =>
      `${prefix}_${(++counter).toString(36)}${Math.random().toString(36).slice(2, 6)}`,
  }
}

/** The highest-numbered plan for an incident: the only one anyone may approve. */
export function currentPlanOf(db: DeskDb, orgId: string, incidentId: string): Plan | undefined {
  let current: Plan | undefined
  for (const plan of db.plans.values()) {
    if (plan.orgId !== orgId || plan.incidentId !== incidentId) continue
    if (!current || plan.number > current.number) current = plan
  }
  return current
}

export function planHash(plan: { rationale: string; steps: readonly string[] }): string {
  return createHash('sha256')
    .update(JSON.stringify([plan.rationale, plan.steps]))
    .digest('hex')
    .slice(0, 12)
}

/** Every table below is scoped to one organization: another tenant's row is not found. */
function owned<T extends { orgId: string }>(row: T | undefined, orgId: string): T | null {
  return row && row.orgId === orgId ? row : null
}

export interface IncidentQuery {
  status?: Incident['status']
}

export function incidentTable(
  db: DeskDb,
  orgId: string,
): ResourceStore<
  Incident,
  IncidentQuery,
  { title: string; severity: Severity; openedBy: string },
  { status: Incident['status'] }
> {
  return {
    get: async (id) => owned(db.incidents.get(id), orgId),
    list: async (query) =>
      [...db.incidents.values()].filter(
        (row) => row.orgId === orgId && (!query?.status || row.status === query.status),
      ),
    create: async ({ title, severity, openedBy }) => {
      const id = db.id('inc')
      const incident: Incident = {
        id,
        orgId,
        title,
        severity,
        status: 'open',
        threadId: `thread_${id}`,
        openedBy,
        version: 1,
      }
      db.incidents.set(id, incident)
      return incident
    },
    update: async (id, { status }) => {
      const current = owned(db.incidents.get(id), orgId)
      if (!current) throw errors.notFound(`No incident ${id}`)
      const next = { ...current, status, version: current.version + 1 }
      db.incidents.set(id, next)
      return next
    },
    delete: async () => {
      throw errors.badRequest('Incidents are resolved, not deleted.')
    },
  }
}

export function planTable(
  db: DeskDb,
  orgId: string,
): ResourceStore<
  Plan,
  { incidentId: string },
  { incidentId: string; rationale: string; steps: string[]; proposedBy: string },
  never
> {
  return {
    get: async (id) => owned(db.plans.get(id), orgId),
    list: async (query) =>
      [...db.plans.values()]
        .filter((row) => row.orgId === orgId && (!query || row.incidentId === query.incidentId))
        .sort((a, b) => a.number - b.number),
    create: async ({ incidentId, rationale, steps, proposedBy }) => {
      if (!owned(db.incidents.get(incidentId), orgId)) {
        throw errors.notFound(`No incident ${incidentId}`)
      }
      const plan: Plan = {
        id: db.id('plan'),
        orgId,
        incidentId,
        number: (currentPlanOf(db, orgId, incidentId)?.number ?? 0) + 1,
        rationale,
        steps,
        hash: planHash({ rationale, steps }),
        proposedBy,
        version: 1,
      }
      db.plans.set(plan.id, plan)
      return plan
    },
    update: async () => {
      throw errors.badRequest('A plan is never edited. Propose a new version.')
    },
    delete: async () => {
      throw errors.badRequest('A plan is never deleted: approvals refer to it.')
    },
  }
}

/** What may happen to an approval. Each is checked and applied in one step. */
export type ApprovalChange =
  | {
      kind: 'decide'
      decision: 'approved' | 'rejected'
      by: string
      note: string | null
      /** What the decider was looking at. Any difference is a conflict. */
      reviewed: { version: number; planVersionId: string; planHash: string }
    }
  | { kind: 'revoke'; by: string }
  | { kind: 'supersede' }

export function approvalTable(
  db: DeskDb,
  orgId: string,
): ResourceStore<
  Approval,
  { incidentId?: string; status?: Approval['status'] },
  { incidentId: string; requestedBy: string; ttlMs: number },
  ApprovalChange
> {
  /**
   * An approval past its deadline reads as expired, and is stored as expired
   * the first time anyone reads it. Nothing has to sweep for it to be true.
   */
  const read = (row: Approval | undefined): Approval | null => {
    const approval = owned(row, orgId)
    if (!approval) return null
    if (approval.status !== 'pending' || Date.parse(approval.expiresAt) > db.now().getTime()) {
      return approval
    }
    const expired: Approval = { ...approval, status: 'expired', version: approval.version + 1 }
    db.approvals.set(expired.id, expired)
    return expired
  }

  return {
    get: async (id) => read(db.approvals.get(id)),
    list: async (query) =>
      [...db.approvals.values()]
        .map(read)
        .filter((row): row is Approval => row !== null)
        .filter(
          (row) =>
            (!query?.incidentId || row.incidentId === query.incidentId) &&
            (!query?.status || row.status === query.status),
        ),
    create: async ({ incidentId, requestedBy, ttlMs }) => {
      // The plan is chosen here, not by the caller: an approval is always for
      // the plan that is current at the moment it is requested.
      const plan = currentPlanOf(db, orgId, incidentId)
      if (!plan) throw errors.badRequest('There is no plan to approve yet.')
      const open = [...db.approvals.values()].find(
        (row) => read(row)?.status === 'pending' && row.planVersionId === plan.id,
      )
      if (open) throw errors.conflict(`Plan ${plan.number} already awaits a decision (${open.id}).`)

      const approval: Approval = {
        id: db.id('apr'),
        orgId,
        incidentId,
        planVersionId: plan.id,
        planHash: plan.hash,
        status: 'pending',
        version: 1,
        requestedBy,
        expiresAt: new Date(db.now().getTime() + ttlMs).toISOString(),
        decidedBy: null,
        decidedAt: null,
        note: null,
      }
      db.approvals.set(approval.id, approval)
      return approval
    },
    update: async (id, change) => {
      const current = read(db.approvals.get(id))
      if (!current) throw errors.notFound(`No approval ${id}`)
      const next = applyChange(db, current, change)
      db.approvals.set(id, next)
      return next
    },
    delete: async () => {
      throw errors.badRequest('Approvals are evidence; they are revoked, not deleted.')
    },
  }
}

function applyChange(db: DeskDb, current: Approval, change: ApprovalChange): Approval {
  const bump = { version: current.version + 1 }

  if (change.kind === 'supersede') {
    if (current.status !== 'pending') return current
    return { ...current, ...bump, status: 'superseded' }
  }

  if (change.kind === 'revoke') {
    if (current.status !== 'pending' && current.status !== 'approved') {
      throw errors.conflict(`This approval is ${current.status}; there is nothing to revoke.`)
    }
    const execution = db.executions.get(current.id)
    if (execution && execution.status !== 'refused') {
      throw errors.conflict(
        'The plan is already being carried out; revoking it now changes nothing.',
      )
    }
    return { ...current, ...bump, status: 'revoked', decidedBy: change.by, decidedAt: now(db) }
  }

  // A decision. Every condition is about the moment of writing, not of reading.
  if (current.status !== 'pending') {
    throw errors.conflict(`This approval is already ${current.status}.`)
  }
  if (change.reviewed.version !== current.version) {
    throw errors.conflict('The approval changed while you were reviewing it. Review it again.')
  }
  if (
    change.reviewed.planVersionId !== current.planVersionId ||
    change.reviewed.planHash !== current.planHash
  ) {
    throw errors.conflict('What you reviewed is not the plan this approval is for.')
  }
  const latest = currentPlanOf(db, current.orgId, current.incidentId)
  if (latest?.id !== current.planVersionId) {
    throw errors.conflict('A newer plan was proposed. This one can no longer be approved.')
  }
  if (change.by === current.requestedBy) {
    throw errors.forbidden('The person who asked for an approval cannot also give it.')
  }
  return {
    ...current,
    ...bump,
    status: change.decision,
    decidedBy: change.by,
    decidedAt: now(db),
    note: change.note,
  }
}

export function executionTable(
  db: DeskDb,
  orgId: string,
): ResourceStore<
  Execution,
  { incidentId: string },
  { approval: Approval; totalSteps: number },
  Partial<Pick<Execution, 'status' | 'completedSteps' | 'detail'>>
> {
  return {
    get: async (id) => owned(db.executions.get(id), orgId),
    list: async (query) =>
      [...db.executions.values()].filter(
        (row) => row.orgId === orgId && (!query || row.incidentId === query.incidentId),
      ),
    create: async ({ approval, totalSteps }) => {
      // Keyed by the approval, so a redelivered job finds the run it started
      // rather than starting another.
      const existing = owned(db.executions.get(approval.id), orgId)
      if (existing) return existing
      const execution: Execution = {
        id: approval.id,
        orgId,
        incidentId: approval.incidentId,
        approvalId: approval.id,
        planVersionId: approval.planVersionId,
        status: 'running',
        completedSteps: 0,
        totalSteps,
        detail: null,
        version: 1,
      }
      db.executions.set(execution.id, execution)
      return execution
    },
    update: async (id, patch) => {
      const current = owned(db.executions.get(id), orgId)
      if (!current) throw errors.notFound(`No execution ${id}`)
      const next = { ...current, ...patch, version: current.version + 1 }
      db.executions.set(id, next)
      return next
    },
    delete: async () => {
      throw errors.badRequest('Executions are evidence; they are never deleted.')
    },
  }
}

const now = (db: DeskDb) => db.now().toISOString()
