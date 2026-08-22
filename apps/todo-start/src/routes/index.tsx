import { createFileRoute, Link } from '@tanstack/react-router'
import { useAction, useCollection } from '@noda/react'
import { useState } from 'react'
import type { TodoApp } from '../server/app'
import type { Todo } from '../todos/schema'
import { TodoStatusById } from '../components/TodoStatusBadge'

export const Route = createFileRoute('/')({ component: TodoListPage })

function TodoListPage() {
  const [title, setTitle] = useState('')

  // Canonical read over HTTP; entities land in the normalized cache and the
  // collection keeps only their keys.
  const todos = useCollection<Todo>('todos.list', { type: 'todo', action: 'todos.list' })
  const createTodo = useAction<TodoApp, 'todos.create'>('todos.create')

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    const trimmed = title.trim()
    if (!trimmed) return
    setTitle('')
    // No refetch call here: creating invalidates todos.list server-side and the
    // collection answers that invalidation with a canonical read.
    await createTodo.run({ title: trimmed })
  }

  return (
    <main>
      <header className="page-header">
        <h1>TodoStack</h1>
        <p className="sub">
          Every Todo is a resource. Executing one opens a thread. Both stay live over one socket.
        </p>
      </header>

      <form onSubmit={submit}>
        <input
          type="text"
          value={title}
          placeholder="What needs doing?"
          onChange={(event) => setTitle(event.target.value)}
        />
        <button type="submit" disabled={createTodo.isPending}>
          {createTodo.isPending ? 'Adding…' : 'Add Todo'}
        </button>
      </form>

      {createTodo.error ? <p className="error">{createTodo.error.message}</p> : null}
      {todos.isLoading && !todos.data ? <p className="sub">Loading…</p> : null}

      <ul className="todo-list">
        {(todos.data ?? []).map((todo) => (
          <li key={todo.id}>
            <Link to="/todos/$todoId" params={{ todoId: todo.id }} className="todo-link">
              <span className="todo-title">{todo.title}</span>
              {/* Subscribes to this Todo's resource topic, so the row goes
                  live during a run happening in another tab (idea doc §32). */}
              <TodoStatusById todoId={todo.id} />
            </Link>
          </li>
        ))}
      </ul>

      {todos.data?.length === 0 ? <p className="sub">Nothing yet. Add the first one.</p> : null}
    </main>
  )
}
