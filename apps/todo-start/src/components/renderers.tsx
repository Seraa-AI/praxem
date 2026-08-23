import { definePartRenderers } from '@noda/react'
import type { TodoApp } from '../server/app'
import { useResource } from '../noda/hooks'
import { TodoStatusBadge } from './TodoStatusBadge'

/**
 * Typed renderers, keyed by part name. A typo in `todos.progress` is a compile
 * error, and each renderer's props are inferred from the part's schema.
 */
export const todoRenderers = definePartRenderers<TodoApp>({
  'todos.progress': ({ progress, message }) => (
    <div className="part part-progress">
      <div className="progress-track">
        <div className="progress-fill" style={{ width: `${Math.round(progress * 100)}%` }} />
      </div>
      <span className="part-label">{message}</span>
      <span className="part-value">{Math.round(progress * 100)}%</span>
    </div>
  ),

  'todos.result': ({ summary }) => (
    <div className="part part-result">
      <span className="part-label">Result</span>
      <p>{summary}</p>
    </div>
  ),

  'todos.failure': ({ message }) => (
    <div className="part part-failure">
      <span className="part-label">Failed</span>
      <p>{message}</p>
    </div>
  ),

  text: ({ text }) => <p className="part part-text">{text}</p>,

  action: ({ actionId, status }) => (
    <div className="part part-action">
      <span className="part-label">Action</span>
      <code>{actionId}</code>
      <span className={`badge badge-${status}`}>{status}</span>
    </div>
  ),

  // A resource part is a ResourceRef, which is also a cache key and a topic —
  // so it can render as a live card rather than a dead mention. The thread stays
  // a log of what was said; the artifacts it names stay current.
  resource: ({ type, id }) => <LiveResource type={type} id={id} />,

  command: ({ action }) => (
    <div className="part part-command">
      <span className="part-label">Command</span>
      <code>{action}</code>
    </div>
  ),

  fallback: ({ part }) => (
    <div className="part">
      <span className="part-label">{part.name}</span>
    </div>
  ),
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
      <div className="part part-resource">
        <span className="part-label">Resource</span>
        <code>
          {type}/{id}
        </code>
      </div>
    )
  }

  return (
    <div className="part part-resource">
      <span className="part-label">Resource</span>
      <span className="todo-title">{todo?.title ?? id}</span>
      {todo ? <TodoStatusBadge status={todo.status} /> : null}
    </div>
  )
}
