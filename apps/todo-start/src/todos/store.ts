import { resourceStore, type ResourceStore } from '@noda/core'
import type { Todo, TodoStatus } from './schema'

export interface TodoQuery {
  status?: TodoStatus | undefined
  /**
   * Which group to read.
   *
   * `undefined` means "no filter", `null` means "top level only". They are
   * different questions and conflating them is how a list of everything ends up
   * rendering the same subtask twice — once under its parent and once at the
   * root.
   */
  parentId?: string | null | undefined
}

export interface CreateTodo {
  title: string
  description?: string | undefined
  parentId?: string | undefined
  threadId: string
}

/** The collection name for one parent's children. */
export function childrenCollection(parentId: string): string {
  return `todos.children:${parentId}`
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
      const byStatus = query?.status ? all.filter((todo) => todo.status === query.status) : all

      if (query?.parentId === undefined) return byStatus
      // `null` asks for the roots; a string asks for one parent's children.
      return byStatus.filter((todo) => (todo.parentId ?? null) === query.parentId)
    },
    async create(data) {
      const now = new Date().toISOString()
      const todo: Todo = {
        id: `todo_${++counter}`,
        title: data.title,
        ...(data.description ? { description: data.description } : {}),
        ...(data.parentId ? { parentId: data.parentId } : {}),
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
  return {
    todos: resourceStore('todo', impl, {
      collection: 'todos.list',
      // A Todo belongs to the root list and, when it is a step of something, to
      // that parent's children. Creating a subtask has to invalidate both, or
      // the parent's list stays stale until an unrelated read happens to
      // refresh it.
      collections: (todo) => [
        // Everything, for anyone reading the whole set.
        'todos.list',
        // And the one list this Todo actually appears in on screen: the roots,
        // or its parent's steps. Naming both is what lets a create refresh the
        // right list without a client asking.
        todo.parentId ? childrenCollection(todo.parentId) : 'todos.roots',
      ],
    }),
  }
}
