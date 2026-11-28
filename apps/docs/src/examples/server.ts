// Included by content/docs/getting-started.mdx. Type-checked with the docs app,
// so the page cannot show code that does not compile.
import {
  createNoda,
  defineApp,
  definePlugin,
  defineResource,
  resourceStore,
  type ResourceStore,
} from '@noda/core'
import { redis } from '@noda/redis'
import { z } from 'zod'

export const TodoSchema = z.object({
  id: z.string(),
  title: z.string(),
  done: z.boolean(),
  updatedAt: z.string(), // read as the version: newer projections replace older ones
})
type Todo = z.infer<typeof TodoSchema>

// Your data layer: anything with get / list / create / update / delete. A Map
// here, so this file runs as it stands; in an app it is your database.
const rows = new Map<string, Todo>()
const todoTable: ResourceStore<Todo, void, { title: string }> = {
  get: async (id) => rows.get(id) ?? null,
  list: async () => [...rows.values()],
  create: async ({ title }) => {
    const todo = {
      id: crypto.randomUUID(),
      title,
      done: false,
      updatedAt: new Date().toISOString(),
    }
    rows.set(todo.id, todo)
    return todo
  },
  update: async (id, patch) => {
    const current = rows.get(id)
    if (!current) throw new Error(`No todo ${id}`)
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() }
    rows.set(id, next)
    return next
  },
  delete: async (id) => void rows.delete(id),
}

const todos = definePlugin({
  id: 'todos',
  store: () => () => ({ todos: resourceStore('todo', todoTable, { serves: TodoSchema }) }),
  resources: { todo: defineResource({ schema: TodoSchema }) },
  actions: (action) => ({
    list: action({
      effect: 'read',
      output: z.array(TodoSchema),
      returns: 'todo',
      execute: (_input, ctx) => ctx.store.todos.list(),
    }),
    create: action({
      describe: 'Add a todo.',
      input: z.object({ title: z.string().min(1) }),
      output: TodoSchema,
      execute: (input, ctx) => ctx.store.todos.create(input),
    }),
  }),
})

export const app = defineApp({ plugins: [todos] })
export type App = typeof app

// `null` is in memory and says so at boot; a URL is Redis.
export const noda = createNoda({ app, storage: redis(process.env.REDIS_URL ?? null) })

// Mount `noda.routes.GET` / `noda.routes.POST` under `/api` in your framework,
// and attach the socket upgrade to your Node server:
//   attachNodeSockets(noda).attach(server)   // from @noda/node-ws
