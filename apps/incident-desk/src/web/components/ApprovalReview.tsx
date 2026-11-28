import { useEffect, useState, type ReactNode } from 'react'
import { lists, type Approval, type Plan } from '../../domain/schema'
import { useAction, useCan, useCollection, useResourceState } from '../client'
import { useViewer } from '../session'
import { personName } from './people'

/**
 * One approval, wherever it appears: as a card in the conversation, or in the
 * incident's workspace. Both read the same record and call the same action, so
 * deciding in one updates the other without either knowing the other exists.
 */
export function ApprovalReview({ id }: { id: string }) {
  const approval = useResourceState({ type: 'approval', id, resolve: true })
  // Kept above the keyed child, so a refusal is still on screen after the
  // record it was about changes underneath it.
  const [refusal, setRefusal] = useState<string | undefined>(undefined)

  if (!approval.data) {
    if (approval.isMissing)
      return <section className="card muted">This approval is not yours to see.</section>
    if (approval.error) return <section className="card error">{approval.error.message}</section>
    return <section className="card muted">Loading the approval…</section>
  }

  return (
    <LoadedApprovalReview
      // A new revision of the approval is a new review: whatever was ticked
      // against the previous one no longer counts.
      key={`${approval.data.id}:${approval.data.planVersionId}:${approval.data.version}`}
      approval={approval.data}
      stale={approval.isStale}
      refusal={refusal}
      onRefusal={setRefusal}
    />
  )
}

/** Exactly what was on screen when the reviewer said they had read it. */
interface Reviewed {
  planVersionId: string
  planHash: string
  approvalVersion: number
}

function LoadedApprovalReview(props: {
  approval: Approval
  stale: boolean
  refusal: string | undefined
  onRefusal: (message: string | undefined) => void
}) {
  const { approval, stale, refusal, onRefusal } = props
  const plan = useResourceState({ type: 'plan', id: approval.planVersionId, resolve: true })
  const viewer = useViewer()
  // The guards' answer, by the manifest: whether to show the decision at all.
  const mayDecide = useCan('remediation.decide')
  const decide = useAction('remediation.decide')
  const revoke = useAction('remediation.revoke')
  const [reviewed, setReviewed] = useState<Reviewed | undefined>(undefined)
  const [note, setNote] = useState('')
  const remaining = useCountdown(approval.expiresAt)

  const pending = approval.status === 'pending' && remaining > 0
  const ownRequest = viewer?.userId === approval.requestedBy
  const busy = decide.isPending || revoke.isPending

  const submit = async (decision: 'approved' | 'rejected') => {
    if (!reviewed) return
    onRefusal(undefined)
    try {
      // From the snapshot, never from the live record: if the record moved
      // since, the server says so rather than approving something unseen.
      await decide.run({
        approvalId: approval.id,
        decision,
        planVersionId: reviewed.planVersionId,
        planHash: reviewed.planHash,
        expectedVersion: reviewed.approvalVersion,
        ...(note.trim() ? { note: note.trim() } : {}),
      })
    } catch (error) {
      onRefusal(error instanceof Error ? error.message : String(error))
    }
  }

  return (
    <section className={`card approval status-${approval.status}`} aria-label="Approval">
      <header className="card-head">
        <span className="eyebrow">Approval</span>
        <StatusPill status={approval.status} />
        {stale ? <span className="hint">refreshing…</span> : null}
        <span className="spacer" />
        {approval.status === 'pending' ? (
          <span className={remaining < 60_000 ? 'hint urgent' : 'hint'}>
            {remaining > 0 ? `lapses in ${formatDuration(remaining)}` : 'lapsed'}
          </span>
        ) : null}
      </header>

      <PlanBody plan={plan.data} loading={plan.isLoading} />

      <p className="meta">
        Asked by {personName(approval.requestedBy)}
        {approval.decidedBy ? ` · ${approval.status} by ${personName(approval.decidedBy)}` : ''}
        {approval.note ? ` · “${approval.note}”` : ''}
      </p>

      {approval.status === 'approved' ? (
        <ExecutionLine
          approval={approval}
          revoke={
            mayDecide ? (
              <RevokeButton
                approval={approval}
                run={revoke.run}
                busy={busy}
                onRefusal={onRefusal}
              />
            ) : null
          }
        />
      ) : null}

      {pending && plan.data ? (
        mayDecide === false ? (
          <p className="hint">An approver has to decide this. You can follow it here.</p>
        ) : ownRequest ? (
          <p className="hint">You asked for this approval, so someone else has to give it.</p>
        ) : mayDecide ? (
          <div className="decide">
            <label className="check">
              <input
                type="checkbox"
                checked={reviewed !== undefined}
                onChange={(event) =>
                  setReviewed(
                    event.target.checked && plan.data
                      ? {
                          planVersionId: plan.data.id,
                          planHash: plan.data.hash,
                          approvalVersion: approval.version,
                        }
                      : undefined,
                  )
                }
              />
              I have read plan v{plan.data.number}
              <code>{plan.data.hash}</code>
            </label>
            <input
              className="note"
              placeholder="Note (optional)"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              aria-label="Decision note"
            />
            <div className="row">
              <button
                className="primary"
                disabled={!reviewed || busy}
                onClick={() => void submit('approved')}
              >
                Approve v{plan.data.number}
              </button>
              <button disabled={!reviewed || busy} onClick={() => void submit('rejected')}>
                Reject
              </button>
            </div>
          </div>
        ) : null
      ) : null}

      {refusal ? (
        <p className="refusal" role="alert">
          {refusal}
        </p>
      ) : null}
    </section>
  )
}

function RevokeButton(props: {
  approval: Approval
  run: (input: { approvalId: string }) => Promise<unknown>
  busy: boolean
  onRefusal: (message: string | undefined) => void
}) {
  return (
    <div className="row">
      <button
        className="quiet"
        disabled={props.busy}
        onClick={() =>
          void props
            .run({ approvalId: props.approval.id })
            .catch((error: unknown) =>
              props.onRefusal(error instanceof Error ? error.message : String(error)),
            )
        }
      >
        Revoke before it runs
      </button>
    </div>
  )
}

function PlanBody({ plan, loading }: { plan: Plan | undefined; loading: boolean }) {
  if (!plan)
    return <p className="hint">{loading ? 'Loading the plan…' : 'The plan is not available.'}</p>
  return (
    <div className="plan">
      <p className="plan-title">
        Plan v{plan.number} <code>{plan.hash}</code>
      </p>
      <p className="rationale">{plan.rationale}</p>
      <ol>
        {plan.steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
    </div>
  )
}

/**
 * The run this approval started, read from the incident's list of runs. Not
 * the execution record itself: it does not exist until the run begins, and a
 * record that does not exist cannot be watched — a list it will join can.
 */
function ExecutionLine({ approval, revoke }: { approval: Approval; revoke: ReactNode }) {
  const runs = useCollection(lists.executionsOf(approval.incidentId), {
    action: 'remediation.executions',
    input: { incidentId: approval.incidentId },
  })
  const run = runs.data?.find((execution) => execution.approvalId === approval.id)
  // Revoking is only meaningful before the run starts; after that the
  // server refuses it, so the control goes away rather than invite a refusal.
  if (!run) {
    return (
      <>
        <p className="execution">Queued to run…</p>
        {revoke}
      </>
    )
  }
  return (
    <div className={`execution run-${run.status}`}>
      <div className="bar" aria-hidden="true">
        <span style={{ width: `${(run.completedSteps / run.totalSteps) * 100}%` }} />
      </div>
      <span>
        {run.status === 'running'
          ? `Running step ${Math.min(run.completedSteps + 1, run.totalSteps)} of ${run.totalSteps}`
          : (run.detail ?? run.status)}
      </span>
    </div>
  )
}

export function StatusPill({ status }: { status: string }) {
  return <span className={`pill pill-${status}`}>{status}</span>
}

function useCountdown(until: string): number {
  const deadline = Date.parse(until)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return Math.max(0, deadline - now)
}

function formatDuration(ms: number): string {
  const seconds = Math.ceil(ms / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}
