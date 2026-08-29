# The API, as decided

Status: a synthesis of decisions taken across the design notes, written as one
picture. Nothing here is built. It exists so the shape can be judged before it is
implemented, and so the notes it draws from stop having to be read together.

Sources: `noda-services-and-roles.md`, `noda-execution-journal.md`,
`noda-resource-projection-contract.md`, `noda-chat-client.md`.

---

## The whole surface, in one file each

```ts
// db.ts — a long-lived thing the application opens
export const db = defineService({
  name: 'prisma',
  start: async () => {
    const prisma = new PrismaClient()
    await prisma.$connect()
    return prisma
  },
  stop: (prisma) => prisma.$disconnect(),
})

// jobs.ts — one driver: how to enqueue, and how to consume
export const jobs = defineJobQueue({
  name: 'bullmq:noda-jobs',
  start: () => new Queue('noda-jobs', { connection }),
  enqueue: (queue, job, options) =>
    queue
      .add(job.actionId, job, { delay: options.delayMs, jobId: options.key })
      .then((queued) => String(queued.id)),
  consume: (queue, run) => {
    const worker = new Worker('noda-jobs', (j) => run(j.data, String(j.id)), { connection })
    return { close: () => worker.close() }
  },
  stop: (queue) => queue.close(),
})

// todos/store.ts — data access, and the only place holding a client
export function createTodoStore({ db }: { db: Service<PrismaClient> }): StoreFactory<TodoStores> {
  return ({ principal }) => ({
    todos: prismaTodos({ client: db(), principal }),
  })
}

// app.ts — what this application is
export const app = defineApp({
  plugins: [sessionPlugin, createTodosPlugin({ store: createTodoStore({ db }), inference, agent })],
  services: { db },
  jobs,
  principal,
})

// runtime.ts — how this deployment runs
export const noda = createNoda({ app, storage: redis(process.env.REDIS_URL ?? null) })

// the process
await noda.run() // serves and consumes: the day-one default
```

Splitting later adds one file and changes one call, and touches nothing above it:

```ts
// worker.ts
await noda.work()
// and the server entry becomes the non-consuming role
```

---

## Who owns what

```text
plugin       domain stores, facilities, actions, threads, parts
application  services, job routing, identity resolution,
             and where its own writes are isolated
deployment   durable storage and process entry points
runtime      startup, invocation lifetime, and shutdown correctness
```

Each line is a decision with a reason, and the reasons are the useful part.

**A store belongs to a plugin** because ownership of data is per-plugin, and
`ctx.store.todos` is only reachable from the plugin that declared it.

**A queue belongs to the application** because `runJob` resolves an action id
against the whole app: a worker consuming any queue will execute any action, so a
per-plugin queue would be declared in one place and used from another.

**`principal` belongs to the application** because the application already depends
on its shape — `requireSession` reads `userId`, every thread policy takes a
principal, every store scopes by `orgId`. How a request becomes one is part of
what the application _is_. `createNoda({ principal })` stays as a deployment
override, the way host middleware wraps application middleware.

**Storage belongs to the deployment** because the thread log, backplane, outbox
and idempotency store are Noda's own durability, not the application's data, and
the same application must be able to run in memory in a test and on Redis in
production without being rebuilt.

---

## The four decisions worth restating

### 1. The transaction is over the invocation, not over the database

Noda manages the lifetime of an action invocation. It does not manage the
correctness of a database.

The current design wraps the whole action body in an application-supplied
transaction and promises that writes and projection intent commit together. That
promise cannot hold once the store is real: the outbox append happens inside the
block, so a Postgres transaction ends up containing a Redis write; and a
twenty-second model call inside a Prisma interactive transaction times out, or
pins a connection and holds locks until the pool collapses.

So: an attempt is claimed, fenced and leased; an outcome is accepted or
discarded; durable runtime state advances exactly once for an accepted outcome;
projections publish after that advancement, at least once, reconciled by version
and cursor. Isolation and rollback belong to the data layer, expressed inside a
store call or as a compensating action.

→ `noda-services-and-roles.md`, `noda-execution-journal.md`

### 2. Everything long-lived has one lifecycle

Services, stores, the job driver, plugins and the app all declare `onStart`
and `onStop`, and the runtime orders them:

```text
storage → services → application → plugins → process-role resources
```

Reverse on shutdown, so a job consumer stops taking work before anything it needs
is released, and a plugin hook always finds its pool open. The queue-specific
close convention disappears.

### 3. Process role is chosen at the entry point

Never in a plugin, a service, a driver, or an environment branch inside
composition. An environment variable may select which entry point a deployment
runs; it must not change what importing the application means.

The combined role is the default because that is where every application starts.

### 4. `returns` promises complete resources

A resource schema is a projection contract, not a table definition — the row is
wider on purpose. A summary is either its own resource type or it declares
nothing and stays raw data.

→ `noda-resource-projection-contract.md`

---

## What this removes

- `createNoda({ jobs })`, and the factory-taking-a-half-built-runtime that came
  with it.
- `todoJobs({ consume })` and every other flag telling application code which
  process it is in.
- `closeIfPossible` — the duck-typed cleanup that existed because queues were not
  part of the lifecycle.
- A transaction runner that spans an inference call.
- `worker.ts`, for any application that has not split yet.

## What it adds

- `defineService`, and `services` on `defineApp`.
- `defineJobQueue`, with `consume` alongside `enqueue`.
- `principal` on `defineApp`.
- A second verb for the non-consuming role, whose name is still open.
- A compile-time relationship between a store's return type and the resource it
  serves.

---

## What is deliberately still open

- **The non-consuming verb.** `serve()` reads best at an entry point and is
  inaccurate in core, because Noda does not own the host's server. `start()`
  already means "lifecycle without waiting". Naming should follow prototypes of a
  TanStack entry, a BullMQ worker and a Temporal worker, not precede them.
- **Driver options typing.** `JobOptions` declaration merging is global type
  state. It is correct about the common case — one queue per process — and wrong
  in principle. Revisit only if a second queue shape appears.
- **Declared rollback.** An action naming a compensation the runtime invokes after
  a failure is a saga step, and it has its own lifecycle questions: does it retry,
  what if it fails, does it hold the lease.
- **Nested entity normalization.** Forbid nesting, or teach `returns` to name
  paths.

---

## The order it should land in

1. Services and lifecycle, because everything else assumes them and the gap is
   real today: a database pool has nowhere to open.
2. `principal` to `defineApp`, which is small and unblocks nothing but makes the
   composition coherent.
3. The job driver to `defineApp`, with `consume` on the driver.
4. Roles, once there is something to run in each.
5. The store/resource type relationship.
6. The invocation-oriented transaction, last, because it is the one that changes
   what the runtime promises rather than where a thing is declared — and it wants
   the execution journal decided first.
