import { useState } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { useAction, useCollection, useResource, useThread } from '../noda/hooks'
import type { Todo } from '../todos/schema'
import { TodoStatusBadge, TodoStatusById } from '../components/TodoStatusBadge'
import { ConnectionBadge } from '../components/ConnectionBadge'
import { useThreadSelection } from '../components/ThreadSelection'

export const Route = createFileRoute('/todos/$todoId')({ component: TodoDetailPage })

function TodoDetailPage() {
  const { todoId } = Route.useParams()

  // Two independent live views of the same work: the resource, and the thread.
  // Opening this page directly means the cache is empty, so the resource says
  // how to read itself over HTTP.
  const todo = useResource({
    type: 'todo',
    id: todoId,
    // todos.get declares `returns: 'todo'`, so calling it is enough — the
    // entity lands in the cache on the way back.
    load: (client) => client.actions.todos.get({ todo: { type: 'todo', id: todoId } }),
  })
  const deleteTodo = useAction('todos.delete')
  const thread = useThread({ id: todo?.threadId })
  const { select } = useThreadSelection()

  // Steps of this Todo, and the Todo it is a step of. Both are ordinary reads —
  // there is no "load the tree" call, only two small questions.
  const steps = useCollection<Todo>(`todos.children:${todoId}`, {
    action: 'todos.list',
    input: { parentId: todoId },
  })
  const parent = useResource({ type: 'todo', id: todo?.parentId, resolve: true })

  if (!todo) {
    return (
      <main>
        <BackLink />
        <p className="sub">Loading…</p>
      </main>
    )
  }

  const running = todo.status === 'running' || thread.status === 'running'

  const execute = () => {
    // Not `client.actions['todos.execute']()` — the request becomes a durable
    // user message, and the work is narrated back into the same thread.
    thread.send({
      parts: [
        { type: 'text', text: `Run “${todo.title}”` },
        {
          type: 'command',
          action: 'todos.execute',
          input: { todo: { type: 'todo', id: todo.id } },
        },
      ],
    })
  }

  return (
    <main>
      <BackLink />

      {parent ? (
        <p className="crumb">
          Step of{' '}
          <Link to="/todos/$todoId" params={{ todoId: parent.id }}>
            {parent.title}
          </Link>
        </p>
      ) : null}

      <header className="page-header">
        <h1>{todo.title}</h1>
        <TodoStatusBadge status={todo.status} />
        <span className="spacer" />
        <ConnectionBadge />
      </header>

      <TodoDescription todo={todo} />

      <div className="actions">
        {/* Canonical status first: `thread.status` only knows what this client
            has seen, so a run started on the list, in another window, or by the
            agent would still read as "Execute" — and clicking it would start a
            second run of something already running. */}
        <button onClick={execute} disabled={running}>
          {running ? 'Running…' : 'Execute'}
        </button>
        {running ? <button onClick={thread.stop}>Stop</button> : null}

        {/* The thread is one click away rather than always on screen: this page
            is about the Todo, and the run is one thing that happened to it. */}
        <button onClick={() => select({ id: todo.threadId, label: todo.title })}>
          Open thread{thread.messages.length > 0 ? ` (${thread.messages.length})` : ''}
        </button>

        <button
          className="danger"
          onClick={() => void deleteTodo.run({ todo: { type: 'todo', id: todo.id } })}
        >
          Delete
        </button>
      </div>

      {steps.data && steps.data.length > 0 ? (
        <section className="detail-steps">
          <h2>Steps</h2>
          <ol className="todo-steps todo-steps-detail">
            {steps.data.map((step, index) => (
              <li key={step.id} className="todo-step">
                <span className="step-index">{index + 1}</span>
                <Link to="/todos/$todoId" params={{ todoId: step.id }} className="todo-title">
                  {step.title}
                </Link>
                <TodoStatusById todoId={step.id} />
              </li>
            ))}
          </ol>
        </section>
      ) : null}
    </main>
  )
}

/**
 * The description, edited in place and shared while you edit it.
 *
 * The value comes from the cache, so another window — or the agent — changing it
 * shows up here. The one rule that makes that bearable is not overwriting what
 * someone is typing: a projection arriving mid-edit updates the record, and this
 * field keeps the draft until it is done with it.
 */
function TodoDescription({ todo }: { todo: Todo }) {
  const setDescription = useAction('todos.setDescription')
  const [draft, setDraft] = useState<string | undefined>(undefined)
  const editing = draft !== undefined
  const value = draft ?? todo.description ?? ''

  const save = () => {
    const next = (draft ?? '').trim()
    setDraft(undefined)
    if (next === (todo.description ?? '')) return
    void setDescription
      .run({ todo: { type: 'todo', id: todo.id }, description: next })
      .catch(() => {})
  }

  return (
    <div className="todo-description">
      <textarea
        value={value}
        rows={2}
        placeholder="Add a description…"
        aria-label="Description"
        onChange={(event) => setDraft(event.target.value)}
        onBlur={save}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setDraft(undefined)
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) event.currentTarget.blur()
        }}
      />
      {editing ? <span className="hint">⌘↵ to save · Esc to discard</span> : null}
    </div>
  )
}

function BackLink() {
  return (
    <Link to="/" className="back">
      ← All Todos
    </Link>
  )
}
