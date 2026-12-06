import { createCaller, type Praxem } from '@praxem/core'
import type { DeskApp } from './app'

/**
 * Something to look at on first load. Written through the actions, as the
 * people who would have written it, so the seed obeys the same rules as use.
 */
export async function seed(praxem: Praxem<DeskApp>): Promise<void> {
  // Typed by the app: each action's input is checked and its output known.
  const ben = createCaller(praxem.runtime, { orgId: 'acme', userId: 'ben' }).actions
  const dev = createCaller(praxem.runtime, { orgId: 'globex', userId: 'dev' }).actions

  const { incident } = await ben.incidents.open({
    title: 'Checkout database connections saturated',
    severity: 'sev1',
  })
  await ben.remediation.propose({
    incidentId: incident.id,
    rationale: 'The connection pool is saturated. Shed load before raising the limit.',
    steps: [
      'Enable read-only mode for the reporting endpoints',
      'Raise the pool limit from 50 to 80',
      'Restart the two replicas with the highest wait time',
    ],
  })
  await ben.remediation.requestApproval({ incidentId: incident.id })

  await ben.incidents.open({ title: 'Errors after the 14:02 deploy', severity: 'sev2' })

  // Another tenant's incident, which nobody in acme should ever see.
  await dev.incidents.open({ title: 'Globex billing exports delayed', severity: 'sev3' })
}
