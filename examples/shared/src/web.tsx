import { createClient, httpTransport, websocketTransport } from '@praxem/client'
import { createPraxemHooks, PraxemProvider } from '@praxem/react'
import { useState, type CSSProperties, type FormEvent } from 'react'
import { NoteSchema } from './schema.ts'
import type { NotesApp } from './server.ts'

/**
 * The same view in every example. `import type` keeps the server out of the
 * browser bundle: the client learns every action and resource from the type.
 */
const { useAction, useCollection, useConnection } = createPraxemHooks<NotesApp>()

function createNotesClient() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return createClient<NotesApp>({
    http: httpTransport('/api'),
    realtime: websocketTransport(`${protocol}//${location.host}/_ai`),
    resources: { note: NoteSchema },
  })
}

/** Mount this. `host` only labels the page with which example is serving it. */
export function NotesRoot({ host }: { host: string }) {
  // Created in the browser, once: one client, one socket, per tab.
  const [client] = useState(createNotesClient)
  return (
    <PraxemProvider client={client}>
      <Notes host={host} />
    </PraxemProvider>
  )
}

function Notes({ host }: { host: string }) {
  const notes = useCollection('note.list', { action: 'notes.list' })
  // A selection: this counter renders only when the count changes, not on
  // every edit to a note.
  const open = useCollection(
    'note.list',
    { action: 'notes.list' },
    { select: (all) => all.filter((note) => !note.done).length },
  )
  const create = useAction('notes.create')
  const toggle = useAction('notes.toggle')
  const remove = useAction('notes.remove')
  const connection = useConnection()
  const [title, setTitle] = useState('')

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!title.trim()) return
    void create.run({ title }).then(() => setTitle(''))
  }

  return (
    <main style={styles.page}>
      <header style={styles.header}>
        <h1 style={styles.title}>Notes</h1>
        <span style={styles.muted}>
          served by {host} · realtime {connection} · {open.data ?? '…'} open
        </span>
      </header>
      <form onSubmit={submit} style={styles.form}>
        <input
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="Add a note, then open this page in a second tab"
          aria-label="New note"
          style={styles.input}
        />
        <button disabled={!title.trim() || create.isPending} style={styles.button}>
          Add
        </button>
      </form>
      {create.error ? <p style={styles.error}>{create.error.message}</p> : null}
      <ul style={styles.list}>
        {notes.data?.map((note) => (
          <li key={note.id} style={styles.item}>
            <label style={styles.label}>
              <input
                type="checkbox"
                checked={note.done}
                onChange={() => void toggle.run({ id: note.id })}
              />
              <span style={note.done ? styles.done : undefined}>{note.title}</span>
            </label>
            <button onClick={() => void remove.run({ id: note.id })} style={styles.quiet}>
              Remove
            </button>
          </li>
        ))}
      </ul>
      {notes.data?.length === 0 ? <p style={styles.muted}>No notes yet.</p> : null}
    </main>
  )
}

const styles = {
  page: { maxWidth: 560, margin: '48px auto', padding: '0 16px', font: '15px/1.5 system-ui' },
  header: { display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' },
  title: { margin: 0, fontSize: 22 },
  muted: { color: '#5a6472', fontSize: 13 },
  form: { display: 'flex', gap: 8, margin: '20px 0' },
  input: { flex: 1, padding: '8px 10px', border: '1px solid #dadfe5', borderRadius: 7 },
  button: { padding: '8px 14px', borderRadius: 7, border: 0, background: '#17202b', color: '#fff' },
  error: { color: '#b4413c' },
  list: { listStyle: 'none', padding: 0, margin: 0 },
  item: {
    display: 'flex',
    justifyContent: 'space-between',
    padding: '8px 0',
    borderBottom: '1px solid #eceff2',
  },
  label: { display: 'flex', gap: 10, alignItems: 'center' },
  done: { textDecoration: 'line-through', color: '#5a6472' },
  quiet: { background: 'none', border: 0, color: '#5a6472', cursor: 'pointer' },
} satisfies Record<string, CSSProperties>
