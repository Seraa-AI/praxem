import { definePluginExtension, serverBinding } from '@praxem/core'
import { z } from 'zod'

/**
 * Seraa's integration contract, reduced to what the nine scenarios exercise.
 *
 * Two halves, kept apart the way Seraa keeps `PluginManifest` and
 * `PluginImplementation` apart: the payload is metadata a catalogue may show,
 * and the server half is behaviour only this process may reach.
 */
export const IntegrationContract = z.object({
  name: z.string(),
  summary: z.string(),
  /** Who makes the service: `google`, `microsoft`. Absent for our own. */
  vendor: z.string().optional(),
  access: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('workspace') }),
    z.object({ kind: z.literal('connection'), provider: z.string() }),
  ]),
  /**
   * Whether new work may be built on it. A withdrawn plugin keeps working for
   * the firms that connected it; it only leaves the catalogue.
   */
  offered: z.boolean().optional(),
})
export type IntegrationContract = z.infer<typeof IntegrationContract>

/** Begins and finishes an OAuth round trip. Server-only: it holds client secrets. */
export interface ConnectionDriver {
  start(context: { state: string }): { url: string }
  /** Exchanges the code the provider returned for the account it grants. */
  complete(context: { code: string }): Promise<{ account: string }>
}

/** How a provider's changes reach us: find what changed, then apply it through `sync`. */
export interface Watcher {
  pollEveryMinutes: number
  /**
   * Item ids changed on this account since the last read, and how to move past
   * them. `cursor` names this batch — Gmail's `historyId`, a Graph delta token —
   * so two workers reading the same changes apply them once.
   */
  discover(account: string): Promise<{ items: string[]; cursor: string; commit: () => void }>
}

/** What Seraa's `PluginImplementation` carries that has no other home in Praxem. */
export interface IntegrationServer {
  connection?: ConnectionDriver
  watcher?: Watcher
}

export const integrationServer = serverBinding<IntegrationServer>()

export const integration = definePluginExtension({
  id: 'seraa.integration',
  schema: IntegrationContract,
  server: integrationServer,
  // The catalogue is built server-side from the plugins it lists, so nothing
  // here needs projecting to a caller on its own.
})

/**
 * Where an action may be invoked from, declared per surface and independently:
 * a button need not be a tool, and a tool need not be a button.
 */
export const ActionExposure = z.object({
  ui: z.object({ presentation: z.enum(['form', 'inline']) }).optional(),
  agent: z.object({ description: z.string() }).optional(),
  /** Seraa's distinction between writing to a provider and writing to ourselves. */
  write: z.enum(['external', 'internal']).optional(),
})

export const exposure = definePluginExtension({
  id: 'seraa.exposure',
  targets: ['action'],
  schema: ActionExposure,
  public: (value) => ({
    ui: value.ui ? { presentation: value.ui.presentation } : null,
    agent: value.agent ? { description: value.agent.description } : null,
  }),
  // A plugin action without its exposure enforced is reachable from every
  // surface, so a process that does not host this must not start.
  requiresHost: true,
})
