import { memoryStore } from '@noda/core'
import { TodoSchema } from './schema'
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

/**
 * Everything about a Todo that is specific to Todos, and nothing else.
 *
 * The CRUD, the org scoping, the ids and timestamps, and — the part worth
 * noticing — the transaction this store commits in all come from `memoryStore`.
 * Rollback is not something this app implements or wires up; it arrives with
 * the store, and `defineApp` finds it there.
 *
 * Swapping in Postgres replaces this call. The plugin, its actions, the runtime
 * and the client are untouched.
 */
export const createTodoStore = memoryStore('todos', {
  resourceType: 'todo',

  // The schema this store must be total over. A row narrower than what `todo`
  // promises a client is now a compile error here, rather than a validation
  // failure on the client naming a type instead of the store that produced it.
  serves: TodoSchema,

  // A Todo belongs to the list of everything, and to the one list it actually
  // appears in on screen: the roots, or its parent's steps. Naming both is what
  // lets a create refresh the right list without a client asking.
  collections: (todo: Todo) => [
    'todos.list',
    todo.parentId ? childrenCollection(todo.parentId) : 'todos.roots',
  ],

  insert: (input: CreateTodo, { id, now }): Todo => ({
    id,
    title: input.title,
    ...(input.description ? { description: input.description } : {}),
    ...(input.parentId ? { parentId: input.parentId } : {}),
    status: 'pending',
    threadId: input.threadId,
    createdAt: now,
    updatedAt: now,
  }),

  matches: (todo: Todo, query: TodoQuery) => {
    if (query.status && todo.status !== query.status) return false
    // `undefined` is no filter; `null` asks for the roots.
    if (query.parentId !== undefined && (todo.parentId ?? null) !== query.parentId) return false
    return true
  },

  compare: (a: Todo, b: Todo) => a.createdAt.localeCompare(b.createdAt),
})
