import { useEffect } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { ThreadView } from '@noda/react'
import { useAction, useResource, useThread } from '../noda/hooks'
import type { TodoApp } from '../server/app'
import { TodoStatusBadge } from '../components/TodoStatusBadge'
import { ConnectionBadge } from '../components/ConnectionBadge'
import { todoRenderers } from '../components/renderers'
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

  // Opening a Todo puts its run in the panel, so navigating to something that is
  // mid-run shows the run rather than the assistant.
  useEffect(() => {
    if (todo) select({ id: todo.threadId, label: todo.title })
  }, [todo?.threadId, todo?.title])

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

      <header className="page-header">
        <h1>{todo.title}</h1>
        <TodoStatusBadge status={todo.status} />
        <span className="spacer" />
        <ConnectionBadge />
      </header>
      {todo.description ? <p className="sub">{todo.description}</p> : null}

      <div className="actions">
        {/* Canonical status first: `thread.status` only knows what this client
            has seen, so a run started on the list, in another window, or by the
            agent would still read as "Execute" — and clicking it would start a
            second run of something already running. */}
        <button onClick={execute} disabled={running}>
          {running ? 'Running…' : 'Execute'}
        </button>
        {running ? <button onClick={thread.stop}>Stop</button> : null}
        <button
          className="danger"
          onClick={() => void deleteTodo.run({ todo: { type: 'todo', id: todo.id } })}
        >
          Delete
        </button>
      </div>

      {/* The panel beside this page shows the same thread through the same
          view. A run is the page's subject, not a side note. */}
      <section className="thread">
        <ThreadView
          messages={thread.messages}
          renderers={todoRenderers}
          empty={<p className="sub">No runs yet. Execute the Todo to start one.</p>}
        />
      </section>
    </main>
  )
}

function BackLink() {
  return (
    <Link to="/" className="back">
      ← All Todos
    </Link>
  )
}
