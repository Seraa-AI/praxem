import { createFileRoute, Link } from '@tanstack/react-router'
import { useAction, useCollection, useNodaClient, useResource } from '../noda/hooks'
import { useEffect, useState } from 'react'
import type { Todo } from '../todos/schema'
import { TodoStatusById } from '../components/TodoStatusBadge'
import { ConnectionBadge } from '../components/ConnectionBadge'
import { useThreadSelection } from '../components/ThreadSelection'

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
    <main>
      <header className="page-header">
        <h1>TodoStack</h1>
        <ConnectionBadge />
      </header>
      <p className="sub">
        Open this page in two windows. Anything you do in one shows up in the other — adds, deletes,
        and status changes all arrive over the same socket.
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
  )
}

/** Seconds a "Later" click puts between now and the run. */
const LATER_SECONDS = 30

function TodoRow({ todo: listed }: { todo: Todo }) {
  const client = useNodaClient()
  const scheduleRun = useAction('todos.schedule')
  // The collection's copy can lag; the cache entry is the live one, and this row
  // is already subscribed to it through the badge below.
  const todo = useResource({ type: 'todo', id: listed.id }) ?? listed
  const remove = useAction('todos.delete')
  const { select } = useThreadSelection()
  const ref = { todo: { type: 'todo' as const, id: todo.id } }

  /**
   * Run it *through its thread*, which is the same path the detail page and the
   * agent use.
   *
   * Calling `todos.execute` straight over HTTP also works — the resource still
   * projects, so the badge still goes running -> completed — but outside a
   * thread `ctx.thread` is a no-op sink, so every progress part the action
   * writes is silently discarded. The work happened and left no record, which
   * is not a trade worth making for one fewer frame.
   */
  const run = () => {
    select({ id: todo.threadId, label: todo.title })
    client.thread(todo.threadId).send({
      parts: [
        // The readable half of the request. A thread is a conversation, so a
        // click should say what it asked for — otherwise the transcript opens
        // with a command card nobody would have spoken.
        { type: 'text', text: `Run “${todo.title}”` },
        { type: 'command', action: 'todos.execute', input: ref },
      ],
    })
  }

  // Canonical status, not a local pending flag: a run started by another window
  // or by the agent is just as real as one started here.
  const running = todo.status === 'running'
  const dueIn = useCountdown(todo.scheduledFor)

  return (
    <li>
      <Link to="/todos/$todoId" params={{ todoId: todo.id }} className="todo-title">
        {todo.title}
      </Link>

      {/* Subscribes to this Todo's resource topic, so the row goes live while
          another window runs it (idea doc §32). */}
      <TodoStatusById todoId={todo.id} />

      <button onClick={run} disabled={running}>
        {running ? 'Running…' : 'Run'}
      </button>

      {/* The same action the agent calls, and the same one an operator would
          hit from a script — scheduling is not a UI feature. */}
      <button
        onClick={() =>
          void scheduleRun.run({ ...ref, delaySeconds: LATER_SECONDS }).catch(() => {})
        }
        disabled={running || scheduleRun.isPending || dueIn !== undefined}
      >
        {dueIn !== undefined ? `Runs in ${dueIn}s` : 'Later'}
      </button>
      <button
        className="link-button"
        onClick={() => select({ id: todo.threadId, label: todo.title })}
      >
        Thread
      </button>
      <button className="danger" onClick={() => void remove.run(ref).catch(() => {})}>
        Delete
      </button>
    </li>
  )
}

/**
 * Seconds until a scheduled run, or undefined when none is due.
 *
 * The due time is on the resource and projects, so this only turns it into
 * something that ticks. When the job fires, `todos.start` clears the field and
 * the countdown disappears the same way it appeared — because the Todo changed,
 * not because this component knew about a timer.
 */
function useCountdown(scheduledFor: string | undefined): number | undefined {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!scheduledFor) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [scheduledFor])

  if (!scheduledFor) return undefined
  const seconds = Math.ceil((new Date(scheduledFor).getTime() - now) / 1000)
  return seconds > 0 ? seconds : 0
}
