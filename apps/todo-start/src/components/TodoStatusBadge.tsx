import { useResource } from '@noda/react'
import type { TodoApp } from '../server/app'
import type { TodoStatus } from '../todos/schema'

export function TodoStatusBadge({ status }: { status: TodoStatus }) {
  return <span className={`badge badge-${status}`}>{status}</span>
}

/**
 * The acceptance test from idea doc §32: this component watches one Todo and
 * knows nothing about threads, yet it moves pending -> running -> completed
 * while an execution streams in another tab.
 */
export function TodoStatusById({ todoId }: { todoId: string }) {
  const todo = useResource<TodoApp, 'todo'>({ type: 'todo', id: todoId })
  return todo ? <TodoStatusBadge status={todo.status} /> : <span className="badge">unknown</span>
}
