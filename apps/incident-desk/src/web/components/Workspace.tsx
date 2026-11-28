import { useState } from 'react'
import { lists, type Incident, type Plan } from '../../domain/schema'
import { useAction, useCollection } from '../client'
import { ApprovalReview, StatusPill } from './ApprovalReview'
import { personName } from './people'

/**
 * The incident without the conversation: plans, approvals and runs, and every
 * control to move them along. Nothing here needs the investigator.
 */
export function Workspace({ incident }: { incident: Incident }) {
  const plans = useCollection(lists.plansOf(incident.id), {
    action: 'remediation.plans',
    input: { incidentId: incident.id },
  })
  const approvals = useCollection(lists.approvalsOf(incident.id), {
    action: 'remediation.approvals',
    input: { incidentId: incident.id },
  })
  const request = useAction('remediation.requestApproval')
  const resolve = useAction('incidents.resolve')
  const [refusal, setRefusal] = useState<string | undefined>(undefined)

  const current = plans.data?.at(-1)
  // One live request per plan version: asking again for a plan that is
  // waiting, or already approved, would only make a second card to ignore.
  const waiting = approvals.data?.some(
    (approval) =>
      approval.planVersionId === current?.id &&
      (approval.status === 'pending' || approval.status === 'approved'),
  )
  const newestFirst = [...(approvals.data ?? [])].reverse()

  return (
    <div className="workspace">
      <header className="incident-head">
        <div>
          <p className="eyebrow">
            {incident.severity.toUpperCase()} · opened by {personName(incident.openedBy)}
          </p>
          <h1>{incident.title}</h1>
        </div>
        <span className="spacer" />
        <StatusPill status={incident.status} />
        {incident.status === 'open' ? (
          <button
            className="quiet"
            disabled={resolve.isPending}
            onClick={() => void resolve.run({ incidentId: incident.id })}
          >
            Mark resolved
          </button>
        ) : null}
      </header>

      <section className="panel">
        <header className="panel-head">
          <h2>Plan</h2>
          <span className="hint">
            {plans.data?.length
              ? `${plans.data.length} version${plans.data.length === 1 ? '' : 's'} · the latest is current`
              : 'No plan yet'}
          </span>
          <span className="spacer" />
          {current && !waiting ? (
            <button
              disabled={request.isPending}
              onClick={() => {
                setRefusal(undefined)
                void request
                  .run({ incidentId: incident.id })
                  .catch((error: unknown) =>
                    setRefusal(error instanceof Error ? error.message : String(error)),
                  )
              }}
            >
              Request approval for v{current.number}
            </button>
          ) : null}
        </header>
        <PlanVersions plans={plans.data ?? []} />
        <ProposeForm incidentId={incident.id} />
        {refusal ? <p className="refusal">{refusal}</p> : null}
      </section>

      <section className="panel">
        <header className="panel-head">
          <h2>Approvals</h2>
          <span className="hint">The same records as the cards in the conversation</span>
        </header>
        {newestFirst.length === 0 ? (
          <p className="hint">Nothing has been put up for approval.</p>
        ) : (
          <div className="stack">
            {newestFirst.map((approval) => (
              <ApprovalReview key={approval.id} id={approval.id} />
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

function PlanVersions({ plans }: { plans: readonly Plan[] }) {
  const [open, setOpen] = useState<string | undefined>(undefined)
  if (plans.length === 0) return null
  const latest = plans.at(-1)
  return (
    <ol className="versions">
      {[...plans].reverse().map((plan) => {
        const expanded = open === plan.id || (open === undefined && plan === latest)
        return (
          <li key={plan.id} className={plan === latest ? 'current' : 'old'}>
            <button className="version-head" onClick={() => setOpen(expanded ? '' : plan.id)}>
              <span>v{plan.number}</span>
              <code>{plan.hash}</code>
              <span className="hint">{plan === latest ? 'current' : 'superseded'}</span>
            </button>
            {expanded ? (
              <div className="plan">
                <p className="rationale">{plan.rationale}</p>
                <ol>
                  {plan.steps.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
              </div>
            ) : null}
          </li>
        )
      })}
    </ol>
  )
}

function ProposeForm({ incidentId }: { incidentId: string }) {
  const propose = useAction('remediation.propose')
  const [editing, setEditing] = useState(false)
  const [rationale, setRationale] = useState('')
  const [steps, setSteps] = useState('')
  const lines = steps
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)

  if (!editing) {
    return (
      <button className="quiet" onClick={() => setEditing(true)}>
        Propose a new version
      </button>
    )
  }
  return (
    <form
      className="propose"
      onSubmit={(event) => {
        event.preventDefault()
        void propose.run({ incidentId, rationale: rationale.trim(), steps: lines }).then(() => {
          setEditing(false)
          setRationale('')
          setSteps('')
        })
      }}
    >
      <input
        placeholder="Why this plan"
        value={rationale}
        onChange={(event) => setRationale(event.target.value)}
        aria-label="Rationale"
      />
      <textarea
        placeholder={'One step per line\nDrain zone b\nScale checkout to 12'}
        rows={4}
        value={steps}
        onChange={(event) => setSteps(event.target.value)}
        aria-label="Steps"
      />
      <p className="hint">A new version supersedes any approval still waiting on the old one.</p>
      <div className="row">
        <button
          className="primary"
          disabled={!rationale.trim() || lines.length === 0 || propose.isPending}
        >
          Propose
        </button>
        <button type="button" className="quiet" onClick={() => setEditing(false)}>
          Cancel
        </button>
      </div>
    </form>
  )
}
