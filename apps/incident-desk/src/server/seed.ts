import type { Principal } from '@noda/core'
import type { Incident } from '../domain/schema'
import type { createDesk } from './app'

/**
 * Something to look at on first load. Written through the actions, as the
 * people who would have written it, so the seed obeys the same rules as use.
 */
export async function seed({ noda }: ReturnType<typeof createDesk>): Promise<void> {
  const as = (principal: Principal) => ({
    call: async <T>(action: string, input: unknown) =>
      (await noda.runtime.invoke<T>(action, input, { principal })).output,
  })
  const ben = as({ orgId: 'acme', userId: 'ben' })
  const dev = as({ orgId: 'globex', userId: 'dev' })

  const { incident } = await ben.call<{ incident: Incident }>('incidents.open', {
    title: 'Checkout database connections saturated',
    severity: 'sev1',
  })
  await ben.call('remediation.propose', {
    incidentId: incident.id,
    rationale: 'The connection pool is saturated. Shed load before raising the limit.',
    steps: [
      'Enable read-only mode for the reporting endpoints',
      'Raise the pool limit from 50 to 80',
      'Restart the two replicas with the highest wait time',
    ],
  })
  await ben.call('remediation.requestApproval', { incidentId: incident.id })

  await ben.call('incidents.open', { title: 'Errors after the 14:02 deploy', severity: 'sev2' })

  // Another tenant's incident, which nobody in acme should ever see.
  await dev.call('incidents.open', { title: 'Globex billing exports delayed', severity: 'sev3' })
}
