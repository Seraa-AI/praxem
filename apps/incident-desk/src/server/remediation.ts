import { definePlugin, errors, resourceStore, threadContext } from '@praxem/core'
import { z } from 'zod'
import { remediationParts } from '../domain/parts'
import {
  ApprovalSchema,
  ExecutionSchema,
  PlanSchema,
  lists,
  type Execution,
} from '../domain/schema'
import { approvalTable, currentPlanOf, executionTable, planTable, type DeskDb } from './db'
import { approver, human, signedIn, viewerOf } from './directory'
import type { RemediationProvider } from './provider'

export interface RemediationOptions {
  db: DeskDb
  provider: RemediationProvider
  /** How long a request waits for a decision before it lapses. */
  approvalTtlMs?: number
}

/**
 * Plans, the approvals that authorize them, and the runs that carry them out.
 *
 * Read the guards before the actions. An agent may propose a plan and ask for
 * it to be approved; only a person, through the interface, holding the
 * approver role, may decide. That is not a convention the agent is asked to
 * follow. The runtime leaves `decide` out of the agent's tools and refuses it
 * on the agent surface, however the call is routed.
 */
export function createRemediationPlugin({
  db,
  provider,
  approvalTtlMs = 15 * 60_000,
}: RemediationOptions) {
  return definePlugin({
    id: 'remediation',
    guards: [signedIn],
    parts: remediationParts,

    // Scoped to the caller's organization when the invocation starts. Another
    // tenant's plan is not hidden by a filter somebody could forget; it is not
    // in the table this invocation was handed.
    store:
      () =>
      ({ principal }) => ({
        plans: resourceStore('plan', planTable(db, principal.orgId), {
          serves: PlanSchema,
          collections: (plan) => ['plan.list', lists.plansOf(plan.incidentId)],
        }),
        approvals: resourceStore('approval', approvalTable(db, principal.orgId), {
          serves: ApprovalSchema,
          collections: (approval) => ['approval.list', lists.approvalsOf(approval.incidentId)],
        }),
        executions: resourceStore('execution', executionTable(db, principal.orgId), {
          serves: ExecutionSchema,
          collections: (execution) => ['execution.list', lists.executionsOf(execution.incidentId)],
        }),
      }),

    resources: (resource) => {
      /** A per-incident list is watchable by whoever can see the incident. */
      const perIncident = (prefix: string) => ({
        owns: (name: string) => name === `${prefix}.list` || name.startsWith(`${prefix}s:`),
        canWatch: ({ name }: { name: string }, ctx: { principal: { orgId: string } }) => {
          if (!name.startsWith(`${prefix}s:`)) return true
          const incident = db.incidents.get(name.slice(`${prefix}s:`.length))
          return incident?.orgId === ctx.principal.orgId
        },
      })
      return {
        plan: resource({
          schema: PlanSchema,
          describe: 'One immutable version of a remediation plan.',
          resolve: async (ids, ctx) =>
            present(await Promise.all(ids.map((id) => ctx.store.plans.get(id)))),
          collections: perIncident('plan'),
        }),
        approval: resource({
          schema: ApprovalSchema,
          describe: 'A request for a person to authorize one plan version.',
          resolve: async (ids, ctx) =>
            present(await Promise.all(ids.map((id) => ctx.store.approvals.get(id)))),
          collections: perIncident('approval'),
        }),
        execution: resource({
          schema: ExecutionSchema,
          describe: 'Carrying out an approved plan, step by step.',
          resolve: async (ids, ctx) =>
            present(await Promise.all(ids.map((id) => ctx.store.executions.get(id)))),
          collections: perIncident('execution'),
        }),
      }
    },

    actions: (action) => {
      const execute = action({
        describe: 'Carry out an approved plan. Run by the scheduler once an approval is given.',
        // Not a tool. A model has no business starting a remediation, even one
        // a person approved: the approval is what starts it.
        guards: [human],
        input: z.object({ approvalId: z.string() }),
        output: z.object({ execution: ExecutionSchema }),
        returns: { execution: 'execution' },
        execute: async ({ approvalId }, ctx) => {
          // Everything is checked again. The approval was valid when it was
          // given; this runs later, perhaps after a revocation, a new plan or a
          // change in who may approve (the guards above have just been re-run
          // as the approver, so a lost role already stopped us).
          const approval = await ctx.store.approvals.get(approvalId)
          if (!approval) throw errors.notFound(`No approval ${approvalId}`)
          const plan = await ctx.store.plans.get(approval.planVersionId)
          if (!plan) throw errors.notFound(`No plan ${approval.planVersionId}`)

          let execution = await ctx.store.executions.create({
            approval,
            totalSteps: plan.steps.length,
          })
          if (execution.status === 'succeeded' || execution.status === 'refused') {
            // A redelivery of finished work. The first outcome stands.
            return { execution }
          }

          const refusal =
            approval.status !== 'approved'
              ? `The approval is ${approval.status}.`
              : currentPlanOf(db, approval.orgId, approval.incidentId)?.id !== plan.id
                ? 'A newer plan was proposed after this one was approved.'
                : null
          if (refusal) {
            execution = await ctx.store.executions.update(execution.id, {
              status: 'refused',
              detail: refusal,
            })
            return { execution }
          }

          execution = await ctx.store.executions.update(execution.id, {
            status: 'running',
            detail: null,
          })
          // Resume where a previous attempt stopped. Each step's key names the
          // intent — this step of this approval — so a step whose effect landed
          // but whose answer was lost is answered by the provider, not redone.
          // Where there is no domain key this good, `ctx.execution.idempotencyKey`
          // is the one Praxem keeps stable across retries of a job.
          for (let index = execution.completedSteps; index < plan.steps.length; index++) {
            const step = plan.steps[index] ?? ''
            try {
              await provider.apply({ key: `${approval.id}:${index}`, step })
            } catch (error) {
              await ctx.store.executions.update(execution.id, {
                status: 'failed',
                detail: `Step ${index + 1} failed: ${error instanceof Error ? error.message : String(error)}`,
              })
              throw error
            }
            execution = await ctx.store.executions.update(execution.id, {
              completedSteps: index + 1,
            })
          }
          execution = await ctx.store.executions.update(execution.id, {
            status: 'succeeded',
            detail: `Applied ${plan.steps.length} step${plan.steps.length === 1 ? '' : 's'}.`,
          })
          return { execution: execution satisfies Execution }
        },
      })

      return {
        execute,

        plans: action({
          describe: "List an incident's plan versions, oldest first. The last is current.",
          effect: 'read',
          input: z.object({ incidentId: z.string() }),
          output: z.array(PlanSchema),
          returns: 'plan',
          execute: (input, ctx) => ctx.store.plans.list(input),
        }),

        approvals: action({
          describe: "List an incident's approvals.",
          effect: 'read',
          input: z.object({ incidentId: z.string() }),
          output: z.array(ApprovalSchema),
          returns: 'approval',
          execute: (input, ctx) => ctx.store.approvals.list(input),
        }),

        executions: action({
          describe: "List an incident's remediation runs.",
          effect: 'read',
          input: z.object({ incidentId: z.string() }),
          output: z.array(ExecutionSchema),
          returns: 'execution',
          execute: (input, ctx) => ctx.store.executions.list(input),
        }),

        propose: action({
          describe:
            'Propose a new version of the remediation plan for an incident. Any approval ' +
            'still waiting on an older version is superseded.',
          input: z.object({
            incidentId: z.string(),
            rationale: z.string().min(1).max(2000),
            steps: z.array(z.string().min(1).max(500)).min(1).max(20),
          }),
          output: z.object({ plan: PlanSchema }),
          returns: { plan: 'plan' },
          execute: async (input, ctx) => {
            const plan = await ctx.store.plans.create({
              ...input,
              proposedBy: ctx.principal.userId ?? 'unknown',
            })
            const waiting = await ctx.store.approvals.list({
              incidentId: input.incidentId,
              status: 'pending',
            })
            for (const approval of waiting) {
              await ctx.store.approvals.update(approval.id, { kind: 'supersede' })
            }
            return { plan }
          },
        }),

        requestApproval: action.with(threadContext(remediationParts))({
          describe:
            'Ask a human approver to authorize the current plan for an incident. You cannot ' +
            'approve it yourself.',
          input: z.object({ incidentId: z.string() }),
          output: z.object({ approval: ApprovalSchema }),
          returns: { approval: 'approval' },
          execute: async ({ incidentId }, ctx) => {
            const approval = await ctx.store.approvals.create({
              incidentId,
              requestedBy: ctx.principal.userId ?? 'unknown',
              ttlMs: approvalTtlMs,
            })
            // The card goes in the conversation only once the record exists, and
            // carries nothing but its id: it shows the approval as it is.
            if (ctx.thread.active) {
              await ctx.thread.write(remediationParts.review({ approvalId: approval.id }))
            }
            return { approval }
          },
        }),

        decide: action({
          describe: 'Approve or reject a plan, naming exactly what you reviewed.',
          guards: [human, approver],
          input: z.object({
            approvalId: z.string(),
            decision: z.enum(['approved', 'rejected']),
            // What was on the reviewer's screen. The repository compares these
            // with the record at the moment of writing, not of reading.
            planVersionId: z.string(),
            planHash: z.string(),
            expectedVersion: z.number(),
            note: z.string().max(1000).optional(),
          }),
          output: z.object({ approval: ApprovalSchema }),
          returns: { approval: 'approval' },
          execute: async (input, ctx) => {
            const by = viewerOf(ctx.principal)?.userId
            if (!by) throw errors.forbidden('Only a person in the directory can decide.')
            const approval = await ctx.store.approvals.update(input.approvalId, {
              kind: 'decide',
              decision: input.decision,
              by,
              note: input.note ?? null,
              reviewed: {
                version: input.expectedVersion,
                planVersionId: input.planVersionId,
                planHash: input.planHash,
              },
            })
            if (approval.status === 'approved') {
              // Approval is not execution. It schedules it, under a key naming
              // the approval, so a retried decision cannot queue it twice.
              await ctx.schedule(
                execute,
                { approvalId: approval.id },
                { key: `remediate:${approval.id}` },
              )
            }
            return { approval }
          },
        }),

        revoke: action({
          describe: 'Withdraw an approval before its plan is carried out.',
          guards: [human, approver],
          input: z.object({ approvalId: z.string() }),
          output: z.object({ approval: ApprovalSchema }),
          returns: { approval: 'approval' },
          execute: async ({ approvalId }, ctx) => ({
            approval: await ctx.store.approvals.update(approvalId, {
              kind: 'revoke',
              by: ctx.principal.userId ?? 'unknown',
            }),
          }),
        }),
      }
    },
  })
}

function present<T>(rows: readonly (T | null)[]): T[] {
  return rows.filter((row): row is T => row !== null)
}

export type RemediationPlugin = ReturnType<typeof createRemediationPlugin>
