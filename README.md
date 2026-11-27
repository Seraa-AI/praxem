# Noda

**AI SDKs solve inference. Noda solves the application around it.**

Noda provides the application primitives around AI — actions, resources, threads,
typed parts, realtime projection and typed clients. Bring your own model stack.

Noda does **not** provide models, model routing, prompt APIs, agents, embeddings,
vector stores or inference providers. It never imports one.

## The model

```text
Resource   what exists and has stable identity
Action     a self-contained unit of domain work
Thread     the durable interaction around that work
Part       typed content rendered inside a message
Topic      a live projection scope
Context    the facilities available while an action executes
Plugin     a unit of domain capability
```

A plugin also declares the _kinds_ of thread it hosts — what parts they carry,
who may take part, and which action answers a message written in words. A thread
definition is a kind of interactive work; a thread is one durable instance of
it, so a resource does not own a thread merely because work can happen on it.

## Standing it up

A plugin declares resources and actions; an app composes plugins; `createNoda`
serves it. The app's type is the only contract the client needs.

```ts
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

// Your data layer: anything with get / list / create / update / delete.
declare const todoTable: ResourceStore<Todo, void, { title: string }>

const todos = definePlugin({
  id: 'todos',
  store: () => () => ({ todos: resourceStore('todo', todoTable, { serves: TodoSchema }) }),
  resources: { todo: defineResource({ schema: TodoSchema }) },
  actions: (action) => ({
    list: action({
      effect: 'read',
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
```

`null` storage is in memory and says so at boot; a URL is Redis. There is no
third state where half of it is durable.

## On the client

```tsx
import { createClient, httpTransport, websocketTransport } from '@noda/client'
import { createNodaHooks, NodaProvider } from '@noda/react'
import type { z } from 'zod'
import { TodoSchema, type App } from './server'

export const client = createClient<App>({
  http: httpTransport('/api'),
  realtime: websocketTransport('/_ai'),
  // Projections are validated: a partial payload never overwrites a full record.
  resources: { todo: TodoSchema },
})

const { useAction, useCollection } = createNodaHooks<App>()

function Todos() {
  // The element type is given by hand for now; inferring it from the action is
  // part of the cache-policy work.
  const todos = useCollection<z.infer<typeof TodoSchema>>('todos', { action: 'todos.list' })
  const create = useAction('todos.create')

  return (
    <ul>
      {todos.data?.map((todo) => (
        <li key={todo.id}>{todo.title}</li>
      ))}
      <li>
        <button onClick={() => void create.run({ title: 'Buy milk' })}>Add</button>
      </li>
    </ul>
  )
}

export function Root() {
  return (
    <NodaProvider client={client}>
      <Todos />
    </NodaProvider>
  )
}
```

Both blocks are [`examples/quickstart`](./examples/quickstart), type-checked in
CI against the packages, so they cannot drift from the API.

## Workspace

| Path                | Package          | What it is                                                |
| ------------------- | ---------------- | --------------------------------------------------------- |
| `packages/core`     | `@noda/core`     | Plugins, actions, resources, parts, threads, projection   |
| `packages/protocol` | `@noda/protocol` | Wire frames, codec, error codes                           |
| `packages/client`   | `@noda/client`   | Normalized cache, topic manager, thread state, transports |
| `packages/react`    | `@noda/react`    | Provider, hooks, typed part rendering                     |
| `packages/node-ws`  | `@noda/node-ws`  | Node `/_ai` upgrade handling and socket sessions          |
| `packages/redis`    | `@noda/redis`    | Redis-backed storage: thread log, backplane, outbox, keys |
| `apps/todo-start`   | `todo-start`     | Reference app on TanStack Start + Node                    |

```bash
pnpm install

# The reference app stores Todos in Postgres and has no in-memory fallback.
pnpm --filter docker dev            # Postgres on 34532, Redis on 6381
pnpm --filter todo-start db:push    # create the tables

pnpm dev        # packages in watch mode + todo-start on :3010
pnpm build
pnpm test
pnpm typecheck
```

`apps/todo-start/.env` needs `DATABASE_URL` and, for the multi-process split,
`REDIS_URL`:

```
DATABASE_URL=postgres://noda:noda@127.0.0.1:34532/noda
REDIS_URL=redis://127.0.0.1:6381
```

Requiring infrastructure is deliberate. A store that fell back to memory when
`DATABASE_URL` was absent would mean two implementations to keep in step, and
the one that quietly diverged would be the one nobody runs — the same defect the
`redis(url ?? null)` switch exists to refuse. Without `DATABASE_URL` the app
fails at boot and says what to start.

With `REDIS_URL` set the app can run split — a web process that serves and
enqueues, and a worker that consumes:

```bash
NODA_SPLIT=1 pnpm --filter todo-start dev    # serves, consumes nothing
pnpm --filter todo-start worker:dev          # consumes, serves nothing
pnpm --filter todo-start prove:split         # checks the claim
```

Same app graph, same storage, same runtime; one verb of difference at the entry
point. `prove:split` is a client of the _web_ process that schedules work and
waits for the projection — so a transition it observes has crossed a process
boundary through the Redis backplane. The last run: the web process logged
`todos.create` and `todos.schedule` and no job executions at all, the worker
logged a 24.5-second `todos.execute`, and the client saw
`pending -> running -> completed`.

## What survives a crash

The same app, used as a rig. Each harness stages one crash from the model in
`docs/ideas/noda-runtime-boundary.md` against a real Redis, a real queue and
real processes ended with `SIGKILL`, and asserts what the runtime promised.

```bash
pnpm --filter todo-start crash               # all five, in scenario order
pnpm --filter todo-start crash:lease         # a worker killed mid-invocation
pnpm --filter todo-start crash:fence         # an attempt outliving its lease
pnpm --filter todo-start crash:schema        # a queued job crossing a deploy
pnpm --filter todo-start crash:projection    # a death between outcome and publish
pnpm --filter todo-start crash:claim         # a death after the claim, before the body
```

They need `pnpm --filter docker dev` running. What each one measured, and what
it changed, is written up in `docs/ideas/noda-execution-journal.md`.

## What a plugin looks like in practice

Simplified from the reference app: `todos.execute` runs inside a thread and narrates its work as
typed parts while it changes a resource:

```ts
execute: async (input, ctx) => {
  const todo = await ctx.store.todos.update(input.todo.id, { status: 'running' })

  for await (const chunk of await ctx.inference.executeTodo(todo)) {
    await ctx.thread.write(todoParts.progress({ todoId: todo.id, ...chunk }))
  }

  return { todo: await ctx.store.todos.update(todo.id, { status: 'completed' }) }
}
```

No `ctx.publish()`, no cache invalidation, no socket sends. The store mutation is
recorded and projected to every subscriber; the thread write is validated, persisted
and streamed. `ctx.inference` is whatever the **application** injected — the runtime
has no idea what it is. The whole plugin is
[`apps/todo-start/src/todos/plugin.ts`](./apps/todo-start/src/todos/plugin.ts).

For how it works inside, read [docs/internals.md](./docs/internals.md). For why it
is shaped this way, read [docs/ideas](./docs/ideas/README.md). For what is not
done yet, read [TODO.md](./TODO.md).

## Invariants worth keeping

1. **Actions return results, never continuations.** The same action works from a
   thread, a direct call or a job. Outside a thread the writer is a no-op sink.
2. **Context is composed, not declared.** A plugin's own stores are base context;
   everything else is composed with `action.with(...)`, and reaching for a facility
   that was not composed is a compile error.
3. **Nothing uncommitted is published.** Changes project at commit boundaries by
   default (`projection: 'on-commit'`), or at action end for transactional stores.
4. **The app owns its topic vocabulary.** The protocol treats a topic as an opaque
   string; the runtime derives identity topics from declared resources.
5. **Plugins know nothing about transport.** No TanStack, no `ws`, no Node HTTP,
   no React, no AI SDK anywhere in `src/todos`.
6. **Validate at both ends.** Part payloads are checked against their schema before
   they are persisted, and again before the client renders them.

## Action effect

Every action declares whether it changes anything. **The default is `'mutate'`.**

```ts
actions: (action) => ({
  list: action({ effect: 'read', execute: ... }), // changes nothing
  create: action({ execute: ... }),               // no effect declared -> 'mutate'
})
```

The default is the restrictive one on purpose. A read mislabelled as a mutation
is merely pessimistic — it loses some caching. A mutation mislabelled as a read
is retried by a cron, a queue and an API caller that all assume replay is free,
and each of those retries writes again. So the dangerous mistake is the one you
have to make deliberately.

`effect` is a property of the work, not a hint for a model. It is the field the
following key off:

| Consumer          | Uses `effect` to decide                                      |
| ----------------- | ------------------------------------------------------------ |
| retry policy      | whether a failed attempt may be replayed at all              |
| idempotency       | whether a request key is required before a queue accepts it  |
| caching           | whether a result may be reused                               |
| cron / scheduling | whether an action is eligible to run unattended              |
| output validation | a read throws on a bad payload; a committed mutation reports |

That last row is the one that surprises people, so it is worth stating plainly:
when output fails its own schema, a **read throws** (nothing happened, nothing is
lost) while a **mutation reports through `onWarning` and still returns its
result** — because the write already committed, and discarding it to punish a
schema mismatch leaves the caller believing nothing happened while the database
disagrees.

Actions without an `output` schema are listed once at startup, since their
results cross the wire unvalidated.

## Transport split

| Transport | Carries                                                                  |
| --------- | ------------------------------------------------------------------------ |
| HTTP      | Canonical reads, ordinary request/response actions                       |
| WebSocket | Threads, message parts, topic membership, resource updates, cancellation |

One socket per client, many logical topics multiplexed over it.

## Status

Pre-1.0. Working end to end in `apps/todo-start`, against Postgres and Redis:

- create / list / read over HTTP, with server-side validation
- execute inside a thread, streaming typed progress parts
- automatic resource projection — a second client watching a Todo sees
  `pending → running → completed` without joining the thread
- disconnect mid-run and replay from a cursor with no duplicates
- collection invalidation answered by a canonical refetch
- Redis storage, a web/worker split, and five crash scenarios run with `SIGKILL`
- typed plugin extensions with validated, public-by-selection metadata

Not done yet, and tracked in [TODO.md](./TODO.md): authorization on resource and
collection topics, a session contract behind the principal, structural
validation and bounds on wire frames, optimistic writes, and approvals.

## Licence

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
