import { memoryStore } from '@noda/core'
import { TodoV2Schema } from './schema'
import type { TodoV2, TodoV2Status } from './schema'

export interface TodoV2Query {
  status?: TodoV2Status | undefined
  parentId?: string | null | undefined
}

export interface CreateTodoV2 {
  title: string
  description?: string | undefined
  parentId?: string | undefined
}

export function todoV2ChildrenCollection(parentId: string): string {
  return `todosV2.children:${parentId}`
}

/**
 * The persistence adapter is Noda-aware, so Actions describe mutations while
 * the runtime derives Resource versions and affected collections.
 */
export const createTodoV2Store = memoryStore('todos', {
  resourceType: 'todo',

  /** The schema this store must be total over. See `MemoryStoreOptions.serves`. */
  serves: TodoV2Schema,

  collections: (todo: TodoV2) => [
    'todosV2.list',
    todo.parentId ? todoV2ChildrenCollection(todo.parentId) : 'todosV2.roots',
  ],

  insert: (input: CreateTodoV2, { id, now }): TodoV2 => ({
    id,
    title: input.title,
    ...(input.description ? { description: input.description } : {}),
    ...(input.parentId ? { parentId: input.parentId } : {}),
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  }),

  matches: (todo: TodoV2, query: TodoV2Query) => {
    if (query.status && todo.status !== query.status) return false
    if (query.parentId !== undefined && (todo.parentId ?? null) !== query.parentId) return false
    return true
  },

  compare: (a: TodoV2, b: TodoV2) => a.createdAt.localeCompare(b.createdAt),
})
