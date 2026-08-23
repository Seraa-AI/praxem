import { createFileRoute, Link } from '@tanstack/react-router'
import { PartRenderer, useAction, useResource, useThread } from '@noda/react'
import type { TodoApp } from '../server/app'
import { TodoStatusBadge } from '../components/TodoStatusBadge'
import { ConnectionBadge } from '../components/ConnectionBadge'
import { todoRenderers } from '../components/renderers'

export const Route = createFileRoute('/todos/$todoId')({ component: TodoDetailPage })

function TodoDetailPage() {
  const { todoId } = Route.useParams()

  // Two independent live views of the same work: the resource, and the thread.
  // Opening this page directly means the cache is empty, so the resource says
  // how to read itself over HTTP.
  const todo = useResource<TodoApp, 'todo'>({
    type: 'todo',
    id: todoId,
    // todos.get declares `returns: 'todo'`, so calling it is enough — the
    // entity lands in the cache on the way back.
    load: (client) => client.actions['todos.get']({ todo: { type: 'todo', id: todoId } }),
  })
  const deleteTodo = useAction<TodoApp, 'todos.delete'>('todos.delete')
  const thread = useThread({ id: todo?.threadId })

  if (!todo) {
    return (
      <main>
        <BackLink />
        <p className="sub">Loading…</p>
      </main>
    )
  }

  const execute = () => {
    // Not `client.actions['todos.execute']()` — the request becomes a durable
    // user message, and the work is narrated back into the same thread.
    thread.send({
      parts: [
        { type: 'resource', resource: { type: 'todo', id: todo.id } },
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
        <button onClick={execute} disabled={thread.status === 'running'}>
          {thread.status === 'running' ? 'Running…' : 'Execute'}
        </button>
        {thread.status === 'running' ? <button onClick={thread.stop}>Stop</button> : null}
        <button
          className="danger"
          onClick={() => void deleteTodo.run({ todo: { type: 'todo', id: todo.id } })}
        >
          Delete
        </button>
      </div>

      <section className="thread">
        {thread.messages.length === 0 ? (
          <p className="sub">No runs yet. Execute the Todo to start one.</p>
        ) : null}

        {thread.messages.map((message) => (
          <article key={message.id} className={`message message-${message.role}`}>
            <span className="message-role">{message.role}</span>
            {message.parts.map((part) => (
              <PartRenderer key={part.id} part={part} renderers={todoRenderers} />
            ))}
            {message.error ? <p className="error">{message.error.message}</p> : null}
          </article>
        ))}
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
