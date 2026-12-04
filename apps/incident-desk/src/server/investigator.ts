import { RuntimeError, type ThreadWriter, type ToolDescriptor } from '@praxem/core'
import { incidentParts } from '../domain/parts'
import type { Incident } from '../domain/schema'

/**
 * The runtime agent: it reads an incident, proposes a plan and asks a person
 * to approve it.
 *
 * Scripted, so the example runs without a model key and its tests are exact.
 * What is not faked is how it acts. It holds no store and no client; it calls
 * the tools `ctx.tools()` hands it, as the `'agent'` surface, through the same
 * guards and validation as a button. Replace the playbook with a model and
 * nothing about what it may do changes, because none of that is decided here.
 */
export async function investigate(input: {
  text: string
  incident: Incident
  ctx: {
    tools: () => Promise<ToolDescriptor[]>
    thread: ThreadWriter<typeof incidentParts>
  }
}): Promise<void> {
  const { text, incident, ctx } = input
  const status = ctx.thread.partId()
  const say = (message: string) =>
    ctx.thread.write(incidentParts.progress({ message }, { id: status }))

  const tools = await ctx.tools()
  const tool = (id: string) => tools.find((candidate) => candidate.id === id)

  await say('Reading the incident')
  const plan = playbook(incident, text)

  const propose = tool('remediation.propose')
  const request = tool('remediation.requestApproval')
  if (!propose || !request) {
    await ctx.thread.text('I have no remediation tools here, so I can only describe what I see.')
    return
  }

  await say('Drafting a plan')
  await propose.call({ incidentId: incident.id, ...plan })

  await say('Asking for approval')
  let requested = true
  try {
    await request.call({ incidentId: incident.id })
  } catch (error) {
    // Another request for this exact plan is already waiting. Say so, rather
    // than pretend a second card is a second decision.
    if (!(error instanceof RuntimeError && error.code === 'conflict')) throw error
    requested = false
  }

  // The point of the demo, stated rather than implied: the agent was never
  // offered the decision, so it cannot route around the person who makes it.
  const canDecide = tool('remediation.decide') !== undefined
  await ctx.thread.text(
    [
      `${plan.rationale}`,
      '',
      plan.steps.map((step, index) => `${index + 1}. ${step}`).join('\n'),
      '',
      requested
        ? 'I have asked for approval below.'
        : 'This plan already has a request waiting for a decision.',
      canDecide
        ? ''
        : 'I can propose and ask, but I cannot approve: deciding is not among my tools. An approver has to review this version.',
    ]
      .join('\n')
      .trim(),
  )
}

/** What a responder would try first, by what the incident and the message mention. */
function playbook(incident: Incident, text: string): { rationale: string; steps: string[] } {
  const said = `${incident.title} ${text}`.toLowerCase()
  if (said.includes('roll back') || said.includes('rollback') || said.includes('deploy')) {
    return {
      rationale: 'The trouble began with the last deploy, so the safest move is to undo it.',
      steps: [
        'Freeze further deploys to the affected service',
        'Roll the service back to the previous release',
        'Confirm the error rate returns to baseline',
      ],
    }
  }
  if (said.includes('database') || said.includes('db') || said.includes('connection')) {
    return {
      rationale: 'The connection pool is saturated. Shed load before raising the limit.',
      steps: [
        'Enable read-only mode for the reporting endpoints',
        'Raise the pool limit from 50 to 80',
        'Restart the two replicas with the highest wait time',
      ],
    }
  }
  return {
    rationale: `Contain the impact of "${incident.title}" first, then look for the cause.`,
    steps: [
      'Route traffic away from the unhealthy zone',
      'Scale the affected service to twice its current size',
      'Page the owning team with the timeline so far',
    ],
  }
}
