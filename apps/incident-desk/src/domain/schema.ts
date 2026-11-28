import { z } from 'zod'

/**
 * The shapes the browser and the server share. No server code is reachable
 * from here, so the client can validate projections with exactly these.
 */

export const SeveritySchema = z.enum(['sev1', 'sev2', 'sev3'])
export type Severity = z.infer<typeof SeveritySchema>

export const IncidentSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  title: z.string(),
  severity: SeveritySchema,
  status: z.enum(['open', 'resolved']),
  /** The conversation about this incident. Created by its first message. */
  threadId: z.string(),
  openedBy: z.string(),
  version: z.number(),
})
export type Incident = z.infer<typeof IncidentSchema>

/**
 * One version of a remediation plan. Never edited: a change is a new version,
 * so an approval can name exactly what was reviewed and still mean it later.
 */
export const PlanSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  incidentId: z.string(),
  /** 1, 2, 3… per incident. The highest is the current plan. */
  number: z.number(),
  rationale: z.string(),
  steps: z.array(z.string()).min(1),
  /** Over the steps and rationale, so a reviewer can check what they saw. */
  hash: z.string(),
  proposedBy: z.string(),
  /** Plans never change, so every plan is version 1. */
  version: z.literal(1),
})
export type Plan = z.infer<typeof PlanSchema>

export const ApprovalStatusSchema = z.enum([
  'pending',
  'approved',
  'rejected',
  'revoked',
  'expired',
  // A newer plan was proposed before anyone decided. Nobody can approve it now.
  'superseded',
])
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>

/**
 * A request for a person to authorize one plan version.
 *
 * A durable record, not a chat prompt: the card in the conversation and the
 * one in the workspace are both views of this.
 */
export const ApprovalSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  incidentId: z.string(),
  planVersionId: z.string(),
  planHash: z.string(),
  status: ApprovalStatusSchema,
  /** The approval's own revision, not the plan's. A decision names the one it saw. */
  version: z.number(),
  requestedBy: z.string(),
  expiresAt: z.string(),
  decidedBy: z.string().nullable(),
  decidedAt: z.string().nullable(),
  note: z.string().nullable(),
})
export type Approval = z.infer<typeof ApprovalSchema>

/**
 * Carrying out an approved plan.
 *
 * Its progress is on the record, not in a chat message, so a reload or a
 * second window sees the same thing and a crashed run leaves evidence.
 */
export const ExecutionSchema = z.object({
  /** One execution per approval: the approval's id, so a redelivery finds it. */
  id: z.string(),
  orgId: z.string(),
  incidentId: z.string(),
  approvalId: z.string(),
  planVersionId: z.string(),
  status: z.enum(['running', 'succeeded', 'failed', 'refused']),
  completedSteps: z.number(),
  totalSteps: z.number(),
  detail: z.string().nullable(),
  version: z.number(),
})
export type Execution = z.infer<typeof ExecutionSchema>

export const ViewerSchema = z.object({
  orgId: z.string(),
  userId: z.string(),
  name: z.string(),
  role: z.enum(['operator', 'approver']),
})
export type Viewer = z.infer<typeof ViewerSchema>

export const ref = <T extends string>(type: T) =>
  z.object({ type: z.literal(type), id: z.string() })

/** Names of the lists the stores invalidate and the resources claim. */
export const lists = {
  plansOf: (incidentId: string) => `plans:${incidentId}`,
  approvalsOf: (incidentId: string) => `approvals:${incidentId}`,
  executionsOf: (incidentId: string) => `executions:${incidentId}`,
}
