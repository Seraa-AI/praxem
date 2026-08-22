import { definePartRenderers } from '@noda/react'
import type { TodoApp } from '../server/app'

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

  resource: ({ type, id }) => (
    <div className="part part-resource">
      <span className="part-label">Resource</span>
      <code>
        {type}/{id}
      </code>
    </div>
  ),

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
