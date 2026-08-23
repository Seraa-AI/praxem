import { createFileRoute, Link } from '@tanstack/react-router'
import { useAction, useCollection } from '../noda/hooks'
import { useState } from 'react'
import type { Todo } from '../todos/schema'
import { TodoStatusById } from '../components/TodoStatusBadge'
import { ConnectionBadge } from '../components/ConnectionBadge'
import { ChatPanel } from '../components/ChatPanel'

/**
 * One shared thread for the workspace, rather than one per user or per visit.
 *
 * A fixed id means two windows are watching the same conversation — the same
 * property the todo list already has, applied to the assistant. Watching your
 * own question answer itself in the other tab is the clearest demonstration
 * that threads are projected, not local state.
 */
const WORKSPACE_THREAD = 'thread_workspace'

export const Route = createFileRoute('/')({ component: TodoListPage })

function TodoListPage() {
  const [title, setTitle] = useState('')

  // Canonical read over HTTP; entities land in the normalized cache and the
  // collection keeps only their keys.
  // No `type` needed: todos.list declares `returns: 'todo'`, so the response
  // carries identified envelopes and the cache normalizes them itself.
  const todos = useCollection<Todo>('todos.list', { action: 'todos.list' })
  const createTodo = useAction('todos.create')

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    const trimmed = title.trim()
    if (!trimmed) return
    setTitle('')
    // No refetch call here: creating invalidates todos.list server-side, and
    // every window watching that collection answers with a canonical read.
    await createTodo.run({ title: trimmed })
  }

  return (
    <div className="workspace">
      <main>
        <header className="page-header">
          <h1>TodoStack</h1>
          <ConnectionBadge />
        </header>
        <p className="sub">
          Open this page in two windows. Anything you do in one shows up in the other — adds,
          deletes, and status changes all arrive over the same socket.
        </p>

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
            <TodoRow key={todo.id} todo={todo} />
          ))}
        </ul>

        {todos.data?.length === 0 ? <p className="sub">Nothing yet. Add the first one.</p> : null}
      </main>

      <ChatPanel threadId={WORKSPACE_THREAD} />
    </div>
  )
}

function TodoRow({ todo }: { todo: Todo }) {
  // Runs the same action the thread runs, straight over HTTP. Outside a thread
  // the writer is a no-op sink, so the action doesn't care (brief §3) — the
  // resource still projects to every window watching it.
  const run = useAction('todos.execute')
  const remove = useAction('todos.delete')
  const ref = { todo: { type: 'todo' as const, id: todo.id } }

  return (
    <li>
      <Link to="/todos/$todoId" params={{ todoId: todo.id }} className="todo-title">
        {todo.title}
      </Link>

      {/* Subscribes to this Todo's resource topic, so the row goes live while
          another window runs it (idea doc §32). */}
      <TodoStatusById todoId={todo.id} />

      <button onClick={() => void run.run(ref).catch(() => {})} disabled={run.isPending}>
        {run.isPending ? 'Running…' : 'Run'}
      </button>
      <button className="danger" onClick={() => void remove.run(ref).catch(() => {})}>
        Delete
      </button>
    </li>
  )
}
