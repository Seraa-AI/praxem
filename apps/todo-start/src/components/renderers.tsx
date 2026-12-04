import { definePartRenderers } from '@praxem/react'
import type { TodoApp } from '../server/app'
import { useResource } from '../praxem/hooks'
import { TodoStatusBadge } from './TodoStatusBadge'

/**
 * Typed renderers, keyed by part name. A typo in `todos.progress` is a compile
 * error, and each renderer's props are inferred from the part's schema.
 */
/**
 * What this app renders differently from the framework defaults.
 *
 * The defaults already read as a conversation — prose first, activity as a
 * quiet line — so an app only overrides where it knows something the framework
 * cannot: that a progress message is a live status line, and that a `resource`
 * mention should be the Todo's title rather than its id.
 */
export const todoRenderers = definePartRenderers<TodoApp>({
  // A live status line, the way an assistant says what it is doing right now.
  // It is transient, so it exists while the work runs and is absent from the
  // transcript afterwards — leaving the outcome, not the play-by-play.
  'todos.progress': ({ progress, message }) => (
    <p className="praxem-status">
      <span className="praxem-status-spinner" aria-hidden="true" />
      {message}
      <span className="praxem-status-pct">{Math.round(progress * 100)}%</span>
    </p>
  ),

  'todos.failure': ({ message }) => <p className="praxem-error">{message}</p>,

  // A mention resolves through the cache and stays current — see LiveResource.
  resource: ({ type, id }) => <LiveResource type={type} id={id} />,

  fallback: ({ part }) => <p className="praxem-activity">{part.name}</p>,
})

/**
 * Resolves the reference through the cache and subscribes to its topic, so the
 * card updates when the Todo changes — including from somewhere else entirely,
 * long after the message was written.
 *
 * `resolve: true` hydrates it through discovery when this client has never
 * loaded the record, which is the normal case for a thread opened cold.
 */
function LiveResource({ type, id }: { type: string; id: string }) {
  const todo = useResource({ type: 'todo', id, resolve: true })

  if (type !== 'todo') {
    return (
      <span className="praxem-ref">
        {type}/{id}
      </span>
    )
  }

  return (
    <span className="praxem-ref">
      {todo?.title ?? id}
      {todo ? <TodoStatusBadge status={todo.status} /> : null}
    </span>
  )
}
