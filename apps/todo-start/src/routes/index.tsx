import { createFileRoute, Link } from '@tanstack/react-router'
import { useAction, useCollection, useNodaClient, useResource } from '../noda/hooks'
import { useEffect, useRef, useState } from 'react'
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
  // Roots only: a step is rendered under its parent, and a list of everything
  // would show each one twice.
  const todos = useCollection<Todo>('todos.roots', {
    action: 'todos.list',
    input: { parentId: 'root' },
  })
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
          <TodoRow key={todo.id} todo={todo} roots={todos.data ?? []} />
        ))}
      </ul>

      {todos.data?.length === 0 ? <p className="sub">Nothing yet. Add the first one.</p> : null}
    </main>
  )
}

/** Seconds a "Later" click puts between now and the run. */
const LATER_SECONDS = 30

/**
 * One Todo, and its steps beneath it.
 *
 * The steps are their own collection — `todos.children:<id>` — so creating one
 * invalidates exactly that list and the root list, and every window watching
 * either refetches. Nothing here subscribes to "the todo tree"; there is no
 * such thing, only small lists that know when they changed.
 */
function TodoRow({ todo: listed, roots }: { todo: Todo; roots: readonly Todo[] }) {
  const client = useNodaClient()
  const scheduleRun = useAction('todos.schedule')
  // The collection's copy can lag; the cache entry is the live one, and this row
  // is already subscribed to it through the badge below.
  const todo = useResource({ type: 'todo', id: listed.id }) ?? listed
  const remove = useAction('todos.delete')
  const move = useAction('todos.move')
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
  const steps = useCollection<Todo>(`todos.children:${todo.id}`, {
    action: 'todos.list',
    input: { parentId: todo.id },
  })

  const [open, setOpen] = useState(true)
  const stepCount = steps.data?.length ?? 0
  const done = (steps.data ?? []).filter((step) => step.status === 'completed').length

  return (
    <li className="todo">
      <div className="todo-main">
        <TodoCheckbox todo={todo} steps={steps.data ?? []} />

        {stepCount > 0 ? (
          <button
            className="todo-disclosure"
            aria-expanded={open}
            aria-label={open ? 'Hide steps' : 'Show steps'}
            onClick={() => setOpen((current) => !current)}
          >
            <span className={open ? 'chevron chevron-open' : 'chevron'} aria-hidden="true" />
          </button>
        ) : (
          <span className="todo-disclosure-spacer" aria-hidden="true" />
        )}

        <Link to="/todos/$todoId" params={{ todoId: todo.id }} className="todo-title">
          {todo.title}
        </Link>

        {/* Subscribes to this Todo's resource topic, so the row goes live while
            another window runs it (idea doc §32). */}
        <TodoStatusById todoId={todo.id} />

        {stepCount > 0 ? (
          <span className="todo-count">
            {done}/{stepCount} steps
          </span>
        ) : null}

        {dueIn !== undefined ? <span className="todo-due">runs in {dueIn}s</span> : null}

        <RowMenu
          disabled={{ run: running, later: running || dueIn !== undefined }}
          // A Todo with steps of its own cannot become a step: one level, and
          // saying so by omission beats a menu item that always errors.
          destinations={stepCount > 0 ? [] : roots.filter((root) => root.id !== todo.id)}
          currentParent={todo.parentId}
          onMove={(parentId) => void move.run({ ...ref, parentId }).catch(() => {})}
          onRun={run}
          onLater={() =>
            void scheduleRun.run({ ...ref, delaySeconds: LATER_SECONDS }).catch(() => {})
          }
          onThread={() => select({ id: todo.threadId, label: todo.title })}
          onDelete={() => void remove.run(ref).catch(() => {})}
        />
      </div>

      {open && stepCount > 0 ? (
        <ol className="todo-steps">
          {(steps.data ?? []).map((step, index) => (
            <TodoStep key={step.id} step={step} index={index + 1} />
          ))}
        </ol>
      ) : null}
    </li>
  )
}

/**
 * Done, without running it.
 *
 * Two verbs rather than a toggle, because `complete` and `reopen` are what
 * someone means — and what an agent asked to "tick off the first three" should
 * be able to call without inferring the current state first.
 */
function TodoCheckbox({ todo, steps }: { todo: Todo; steps?: readonly Todo[] }) {
  const complete = useAction('todos.complete')
  const reopen = useAction('todos.reopen')
  const box = useRef<HTMLInputElement>(null)

  const isComplete = todo.status === 'completed'
  const total = steps?.length ?? 0
  const finished = (steps ?? []).filter((step) => step.status === 'completed').length

  // A tick claims the whole group is done. With steps outstanding that is not
  // true of the group even when it is true of this Todo, so the box shows a
  // dash: something here is settled and something is not.
  const checked = total === 0 ? isComplete : isComplete && finished === total
  const partial = !checked && (isComplete || finished > 0)

  // `indeterminate` is a DOM property, not an attribute — React will not set it
  // from JSX, so it has to be written to the node.
  useEffect(() => {
    if (box.current) box.current.indeterminate = partial
  }, [partial])

  const busy = complete.isPending || reopen.isPending

  return (
    <input
      ref={box}
      type="checkbox"
      className="todo-check"
      checked={checked}
      disabled={busy || todo.status === 'running'}
      // The visual describes the group; the click acts on this Todo. Basing the
      // verb on the composite would make clicking a part-done parent do nothing
      // the person can see.
      aria-label={isComplete ? `Reopen ${todo.title}` : `Complete ${todo.title}`}
      onChange={() => {
        const ref = { todo: { type: 'todo' as const, id: todo.id } }
        void (isComplete ? reopen.run(ref) : complete.run(ref)).catch(() => {})
      }}
    />
  )
}

/**
 * Row actions, behind one control.
 *
 * A list is for reading: forty rows of four buttons each is a wall, and the
 * thing people actually scan for — what it is and how it is going — competes
 * with controls they use occasionally. The menu keeps the row to title, status
 * and progress, and puts the verbs one click away.
 */
function RowMenu({
  disabled,
  destinations,
  currentParent,
  onMove,
  onRun,
  onLater,
  onThread,
  onDelete,
}: {
  disabled: { run: boolean; later: boolean }
  /** Todos this one could become a step of. */
  destinations: readonly Todo[]
  currentParent: string | undefined
  onMove: (parentId: string) => void
  onRun: () => void
  onLater: () => void
  onThread: () => void
  onDelete: () => void
}) {
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<'actions' | 'move'>('actions')
  const container = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return

    const close = (event: Event) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }

    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const choose = (action: () => void) => () => {
    setOpen(false)
    setView('actions')
    action()
  }

  // Reopening always lands on the actions, never mid-way through a move nobody
  // remembers starting.
  const toggle = () => {
    setView('actions')
    setOpen((current) => !current)
  }

  return (
    <div className="row-menu" ref={container}>
      <button
        className="row-menu-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Actions"
        onClick={toggle}
      >
        ⋯
      </button>

      {open && view === 'actions' ? (
        <div className="row-menu-popover" role="menu">
          <button role="menuitem" onClick={choose(onRun)} disabled={disabled.run}>
            Run now
          </button>
          <button role="menuitem" onClick={choose(onLater)} disabled={disabled.later}>
            Run in 30s
          </button>
          <button role="menuitem" onClick={choose(onThread)}>
            View thread
          </button>
          <div className="row-menu-divider" />
          <button
            role="menuitem"
            onClick={() => setView('move')}
            disabled={destinations.length === 0 && !currentParent}
          >
            Move to…
          </button>
          <button role="menuitem" className="danger" onClick={choose(onDelete)}>
            Delete
          </button>
        </div>
      ) : null}

      {open && view === 'move' ? (
        <div className="row-menu-popover" role="menu">
          <button role="menuitem" className="row-menu-back" onClick={() => setView('actions')}>
            ← Move to…
          </button>
          <div className="row-menu-divider" />
          {currentParent ? (
            <button role="menuitem" onClick={choose(() => onMove('root'))}>
              Top level
            </button>
          ) : null}
          {destinations.map((destination) => (
            <button
              key={destination.id}
              role="menuitem"
              disabled={destination.id === currentParent}
              onClick={choose(() => onMove(destination.id))}
            >
              {destination.title}
            </button>
          ))}
          {destinations.length === 0 && !currentParent ? (
            <p className="row-menu-empty">Nothing to group under yet.</p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** A step reads as part of its parent, so it gets less chrome, not a smaller copy. */
function TodoStep({ step, index }: { step: Todo; index: number }) {
  const live = useResource({ type: 'todo', id: step.id }) ?? step

  return (
    <li className="todo-step">
      <TodoCheckbox todo={live} />
      <span className="step-index">{index}</span>
      <Link to="/todos/$todoId" params={{ todoId: live.id }} className="todo-title">
        {live.title}
      </Link>
      <TodoStatusById todoId={live.id} />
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
