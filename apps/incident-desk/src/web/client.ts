import { createClient, httpTransport, websocketTransport } from '@praxem/client'
import { createPraxemHooks } from '@praxem/react'
import { incidentParts, remediationParts } from '../domain/parts'
import { ApprovalSchema, ExecutionSchema, IncidentSchema, PlanSchema } from '../domain/schema'
import type { DeskApp } from '../server/app'

/**
 * One client for the page. The principal is fixed for its lifetime: switching
 * person reloads, so nothing one person's session cached can be shown to the
 * next. An app that switches in place calls `client.reset()` instead.
 */
export const client = createClient<DeskApp>({
  http: httpTransport('/api'),
  realtime: websocketTransport(
    `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/_ai`,
  ),
  // Validated on arrival: a part or record that does not match is dropped and
  // reported, not rendered.
  parts: {
    'incidents.progress': incidentParts.progress,
    'remediation.review': remediationParts.review,
  },
  resources: {
    incident: IncidentSchema,
    plan: PlanSchema,
    approval: ApprovalSchema,
    execution: ExecutionSchema,
  },
  onError: (error) => console.warn('[praxem]', error.message),
})

export const { useAction, useCan, useCollection, useConnection, useResourceState, useThread } =
  createPraxemHooks<DeskApp>()
