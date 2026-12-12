import {
  errors,
  resourceStore,
  suppliedEntries,
  type ResourceStore,
  type StoreFactory,
} from '@praxem/core'
import type { PrismaClient, Todo as TodoRow } from '../generated/prisma/client'
import type { Service } from '@praxem/core'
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

export type TodoStores = {
  todos: ResourceStore<Todo, TodoQuery, CreateTodo, Partial<Todo>>
}

/**
 * Everything about a Todo that is specific to Todos, and nothing else.
 *
 * Postgres, with no in-memory alternative. A reference application that kept
 * one would have two implementations to hold in step, and the second would be
 * the one that quietly diverged — so this needs infrastructure before
 * `pnpm dev` does anything, and says so loudly at boot rather than falling back.
 *
 * Two things are worth noticing about what is NOT here. There is no transaction
 * runner: `todos.execute` spends about twenty seconds waiting on a model, and a
 * runner spanning the invocation would hold a Postgres connection for all of it
 * — pinning it, holding locks, and collapsing the pool under any concurrency.
 * Atomicity across several writes is expressed where it can be honoured, which
 * for this plugin is compensation: `todos.execute` invokes `todos.start` and
 * `todos.fail` as separate invocations precisely so their writes commit
 * independently of the long run between them, and sets `transaction: false`
 * so that holds under a runner too.
 *
 * And there is no `orgId` at any call site. It is bound once, here, from the
 * principal the factory is given. A store that leaves scoping to each caller is
 * a tenancy bug waiting for its first second customer.
 */
export function createTodoStore(client: Service<PrismaClient>): StoreFactory<TodoStores> {
  // Called per invocation, so the client is read at use rather than captured at
  // composition: the service may not have started when this factory was built,
  // and `client()` says so loudly instead of handing back an undefined pool.
  return ({ principal }) => ({ todos: todoStore(client(), principal.orgId) })
}

function todoStore(client: PrismaClient, orgId: string) {
  return resourceStore<typeof TodoSchema, Todo, TodoQuery, CreateTodo, Partial<Todo>>(
    'todo',
    {
      async get(id) {
        const row = await client.todo.findFirst({ where: { id, orgId, deletedAt: null } })
        return row ? toTodo(row) : null
      },

      async list(query) {
        const rows = await client.todo.findMany({
          where: {
            orgId,
            deletedAt: null,
            ...(query?.status ? { status: query.status } : {}),
            // `undefined` is no filter; `null` asks for the roots. Prisma reads
            // an explicit `null` as IS NULL and an absent key as no condition,
            // which is the same distinction the query type makes.
            ...(query?.parentId !== undefined ? { parentId: query.parentId } : {}),
          },
          orderBy: { createdAt: 'asc' },
        })
        return rows.map(toTodo)
      },

      async create(data) {
        const now = new Date()
        const row = await client.todo.create({
          data: {
            id: `todo_${crypto.randomUUID()}`,
            orgId,
            title: data.title,
            description: data.description ?? null,
            status: 'pending',
            parentId: data.parentId ?? null,
            threadId: data.threadId,
            createdAt: now,
            updatedAt: now,
          },
        })
        return toTodo(row)
      },

      async update(id, patch) {
        // Scoped by orgId in the same statement as the write, so a caller who
        // guessed an id from another tenant updates nothing rather than
        // updating something. `updateMany` is what makes the scope part of the
        // WHERE; `update` takes a unique key and would ignore it.
        const { count } = await client.todo.updateMany({
          where: { id, orgId, deletedAt: null },
          data: {
            ...suppliedEntries({
              title: patch.title,
              description: patch.description,
              status: patch.status,
              summary: patch.summary,
              scheduledFor: patch.scheduledFor ? new Date(patch.scheduledFor) : undefined,
            }),
            // `parentId: undefined` means "no change" everywhere else in Prisma,
            // so clearing a parent has to be said explicitly as null.
            ...('parentId' in patch ? { parentId: patch.parentId ?? null } : {}),
            updatedAt: new Date(),
          },
        })
        if (count === 0) throw errors.notFound(`No todo with id ${id}`)

        const row = await client.todo.findFirstOrThrow({ where: { id, orgId } })
        return toTodo(row)
      },

      async delete(id) {
        // Soft, because `deletedAt` is a column the resource schema does not
        // mention and a client must never see. The row stays; the projection
        // stops.
        const { count } = await client.todo.updateMany({
          where: { id, orgId, deletedAt: null },
          data: { deletedAt: new Date() },
        })
        if (count === 0) throw errors.notFound(`No todo with id ${id}`)
      },
    },
    {
      // The schema this store must be total over. A row narrower than what
      // `todo` promises a client is a compile error here, rather than a
      // validation failure on the client naming a type instead of the store
      // that produced it.
      serves: TodoSchema,

      // A Todo belongs to the list of everything, and to the one list it
      // actually appears in on screen: the roots, or its parent's steps. Naming
      // both is what lets a create refresh the right list without a client
      // asking.
      collections: (todo) => [
        'todos.list',
        todo.parentId ? childrenCollection(todo.parentId) : 'todos.roots',
      ],
    },
  )
}

/**
 * Row to resource: the narrowing, in one place.
 *
 * Every column the schema does not declare stops here — `orgId`, `deletedAt`,
 * and whatever is added next. Dates become ISO strings because that is what
 * crosses the wire and what `TodoSchema` declares.
 */
function toTodo(row: TodoRow): Todo {
  return {
    id: row.id,
    title: row.title,
    status: row.status as TodoStatus,
    threadId: row.threadId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...suppliedEntries({
      description: row.description ?? undefined,
      parentId: row.parentId ?? undefined,
      summary: row.summary ?? undefined,
      scheduledFor: row.scheduledFor?.toISOString(),
    }),
  }
}
