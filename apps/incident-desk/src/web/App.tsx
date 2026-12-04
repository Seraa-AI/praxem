import { useState } from 'react'
import { SeveritySchema, type Severity } from '../domain/schema'
import { people } from '../server/directory'
import { useAction, useCollection, useConnection } from './client'
import { Conversation } from './components/Conversation'
import { StatusPill } from './components/ApprovalReview'
import { Workspace } from './components/Workspace'
import { signInAs, useViewer } from './session'

export function App() {
  const viewer = useViewer()
  if (viewer === undefined) return <div className="boot">Signing in…</div>
  if (viewer === null) return <SignIn />
  return <Desk />
}

function Desk() {
  const incidents = useCollection('incident.list', { action: 'incidents.list' })
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const incident = incidents.data?.find((row) => row.id === selected) ?? incidents.data?.[0]

  return (
    <div className="shell">
      <TopBar />
      <div className="desk">
        <nav className="incidents" aria-label="Incidents">
          <OpenIncident onOpened={setSelected} />
          <ul>
            {incidents.data?.map((row) => (
              <li key={row.id}>
                <button
                  className={row.id === incident?.id ? 'incident selected' : 'incident'}
                  onClick={() => setSelected(row.id)}
                >
                  <span className={`sev sev-${row.severity}`}>{row.severity}</span>
                  <span className="incident-title">{row.title}</span>
                  {row.status === 'resolved' ? <StatusPill status="resolved" /> : null}
                </button>
              </li>
            ))}
          </ul>
          {incidents.data?.length === 0 ? (
            <p className="hint">No incidents in this organization.</p>
          ) : null}
        </nav>
        {incident ? (
          <>
            <main className="main">
              <Workspace incident={incident} />
            </main>
            <Conversation key={incident.id} incident={incident} />
          </>
        ) : (
          <main className="main">
            <p className="hint">
              {incidents.isLoading ? 'Loading…' : 'Open an incident to begin.'}
            </p>
          </main>
        )}
      </div>
    </div>
  )
}

function TopBar() {
  const viewer = useViewer()
  const connection = useConnection()
  return (
    <header className="topbar">
      <span className="wordmark">
        incident<span className="caret">_</span>desk
      </span>
      <span className="hint">built on Praxem</span>
      <span className="spacer" />
      <span className={`conn conn-${connection}`} title={`Realtime: ${connection}`}>
        {connection}
      </span>
      <label className="who">
        <span className="hint">Signed in as</span>
        <select value={viewer?.userId ?? ''} onChange={(event) => signInAs(event.target.value)}>
          {people.map((person) => (
            <option key={person.userId} value={person.userId}>
              {person.name} · {person.role} · {person.orgId}
            </option>
          ))}
        </select>
      </label>
    </header>
  )
}

function OpenIncident({ onOpened }: { onOpened: (id: string) => void }) {
  const open = useAction('incidents.open')
  const [title, setTitle] = useState('')
  const [severity, setSeverity] = useState<Severity>('sev2')
  return (
    <form
      className="open-incident"
      onSubmit={(event) => {
        event.preventDefault()
        void open.run({ title: title.trim(), severity }).then(({ incident }) => {
          setTitle('')
          onOpened(incident.id)
        })
      }}
    >
      <input
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        placeholder="What is wrong?"
        aria-label="Incident title"
      />
      <select
        value={severity}
        onChange={(event) => setSeverity(SeveritySchema.parse(event.target.value))}
        aria-label="Severity"
      >
        {SeveritySchema.options.map((option) => (
          <option key={option}>{option}</option>
        ))}
      </select>
      <button className="primary" disabled={title.trim().length < 3 || open.isPending}>
        Open
      </button>
    </form>
  )
}

function SignIn() {
  return (
    <div className="sign-in">
      <h1>
        incident<span className="caret">_</span>desk
      </h1>
      <p>
        Pick someone to be. The demo has two organizations; try two windows as two approvers of the
        same one, and decide the same approval at once.
      </p>
      <ul>
        {people.map((person) => (
          <li key={person.userId}>
            <button onClick={() => signInAs(person.userId)}>
              <strong>{person.name}</strong>
              <span className="hint">
                {person.role} · {person.orgId}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
