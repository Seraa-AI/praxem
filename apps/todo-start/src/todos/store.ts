import { resourceStore, type ResourceStore } from '@noda/core'
import type { Todo, TodoStatus } from './schema'

export interface TodoQuery {
  status?: TodoStatus | undefined
}

export interface CreateTodo {
  title: string
  description?: string | undefined
  threadId: string
}

export type TodoStore = ResourceStore<Todo, TodoQuery, CreateTodo, Partial<Todo>>

/**
 * In-memory for the spike, shaped like the Redis layout the brief describes
 * (HASH todo:{org}:{id} + ZSET todos:{org}), so swapping the backing store does
 * not touch actions, the runtime or the client.
 */
const byOrg = new Map<string, Map<string, Todo>>()
let counter = 0

export function createTodoStore({ organizationId }: { organizationId: string }): {
  todos: TodoStore
} {
  const todos = byOrg.get(organizationId) ?? new Map<string, Todo>()
  byOrg.set(organizationId, todos)

  const impl: TodoStore = {
    async get(id) {
      return todos.get(id) ?? null
    },
    async list(query) {
      const all = [...todos.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      return query?.status ? all.filter((todo) => todo.status === query.status) : all
    },
    async create(data) {
      const now = new Date().toISOString()
      const todo: Todo = {
        id: `todo_${++counter}`,
        title: data.title,
        ...(data.description ? { description: data.description } : {}),
        status: 'pending',
        threadId: data.threadId,
        createdAt: now,
        updatedAt: now,
      }
      todos.set(todo.id, todo)
      return todo
    },
    async update(id, patch) {
      const current = todos.get(id)
      if (!current) throw new Error(`No todo with id ${id}`)
      const next: Todo = {
        ...current,
        ...patch,
        id: current.id,
        updatedAt: new Date().toISOString(),
      }
      todos.set(id, next)
      return next
    },
    async delete(id) {
      if (!todos.delete(id)) throw new Error(`No todo with id ${id}`)
    },
  }

  // Binding the store to its resource type is what lets the runtime record
  // mutations and project them; actions never publish anything themselves.
  return { todos: resourceStore('todo', impl, { collection: 'todos.list' }) }
}
