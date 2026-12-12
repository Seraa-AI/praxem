# The API, as decided

Status: **items 1–5 are built.** This was written as one picture before any of it
existed, so the shape could be judged first; it is now also the record of what
shipped and where the implementation departed from the sketch. Item 6 — the
invocation-oriented transaction — is built as a per-action opt-out rather than
a new default; see its departure below.

Departures are marked inline. The two that matter: `jobs` became `runners`,
plural and keyed by execution class; and the store/resource relationship is
enforced at the store rather than by tying generics at `definePlugin`, because
the tie could not be made to hold.

Sources: `praxem-services-and-roles.md`, `praxem-execution-journal.md`,
`praxem-resource-projection-contract.md`, `praxem-chat-client.md`.

---

## The whole surface, in one file each

```ts
// db.ts — a long-lived thing the application opens
export const db = defineService({
  name: 'prisma',
  kind: 'database',
  start: async () => {
    const prisma = new PrismaClient()
    await prisma.$connect()
    return prisma
  },
  stop: (prisma) => prisma.$disconnect(),
})

// documents.ts — a service core has never heard of, managed the same way
export const documents = defineService({
  name: 'hocuspocus',
  kind: 'documents',
  start: () => new Hocuspocus({ port: 1234 }),
  stop: (server) => server.destroy(),
})

// runners.ts — one driver: how to enqueue, and how to consume
export const background = defineRunner({
  name: 'bullmq:praxem-jobs',
  start: () => new Queue('praxem-jobs', { connection }),
  enqueue: (queue, job, options) =>
    queue
      .add(job.actionId, job, { delay: options.delayMs, jobId: options.key })
      .then((queued) => String(queued.id)),
  consume: (queue, run) => {
    const worker = new Worker('praxem-jobs', (j) => run(j.data, String(j.id)), { connection })
    return { close: () => worker.close() }
  },
  stop: (queue) => queue.close(),
})

// todos/plugin.ts — the plugin declares what it needs, in the place it uses it
store: (services: { db: Service<PrismaClient> }) => createTodoStore(services.db),

// todos/store.ts — data access, and the only place holding a client
export function createTodoStore(client: Service<PrismaClient>): StoreFactory<TodoStores> {
  // Read at use rather than captured at composition: the service may not have
  // started when this factory was built, and `client()` says so.
  return ({ principal }) => ({
    todos: resourceStore('todo', prismaTodos(client(), principal.orgId), {
      serves: TodoSchema,
      collections: (todo) => ['todos.list', ...],
    }),
  })
}

// app.ts — what this application is
export const app = defineApp({
  plugins: [sessionPlugin, createTodosPlugin({ inference, agent })],
  services: { db, documents },
  runners: { background, durable: temporal },
  defaultRunner: 'background',
  principal,
})

// runtime.ts — how this deployment runs
export const praxem = createPraxem({ app, storage: redis(process.env.REDIS_URL ?? null) })

// the process
await praxem.run() // serves and consumes: the day-one default
```

The process, when a framework owns the loop rather than Praxem:

```ts
// server.ts — TanStack owns HTTP; Praxem opens the app mounted inside it
export default await praxem.mount(createServerEntry({ fetch: handler.fetch }))
```

Splitting later adds one file and changes one call, and touches nothing above it:

```ts
// worker.ts
await praxem.work()
// or, for a worker that takes only one class:
await praxem.work({ runners: ['durable'] })
// and the server entry calls praxem.start(), which consumes nothing
```

**Departure: `jobs` became `runners`.** Singular and vendor-shaped in the sketch;
plural and keyed by execution class in the build, because an application wanting
BullMQ for quick retried work and Temporal for work that must survive a deploy
should express that as two classes rather than two apps. `runners-and-background-execution.md`
had already argued the vocabulary — a client may ask for `background`, never for
`bullmq` — so a plugin schedules against a class and never learns which product
answers. `defaultRunner` is required once there is more than one, checked at
`defineApp`: first-declared-wins would mean an app that gained a runner silently
kept using the old one.

**Departure: services carry a `kind`.** `'database'`, `'runner'`, or anything an
application invents. Core gives special meaning to exactly one — `runner`, which
it knows how to consume from — and opens and closes the rest without needing to
have heard of them. A `defineRunner` is a `defineService` with `kind: 'runner'`
plus somewhere to put work and somewhere to take it from, so it inherits the
counted starts and the use-before-start error rather than copying them.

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
what the application _is_. `createPraxem({ principal })` stays as a deployment
override, the way host middleware wraps application middleware.

**Storage belongs to the deployment** because the thread log, backplane, outbox
and idempotency store are Praxem's own durability, not the application's data, and
the same application must be able to run in memory in a test and on Redis in
production without being rebuilt.

---

## The four decisions worth restating

### 1. The transaction is over the invocation, not over the database

Praxem manages the lifetime of an action invocation. It does not manage the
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

→ `praxem-services-and-roles.md`, `praxem-execution-journal.md`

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

Half of this is now enforced. A store declares the schema it serves —
`memoryStore('todos', { resourceType: 'todo', serves: TodoSchema, … })` — and a
row narrower than that schema is a compile error at the store. A row _wider_
than it still compiles, which is the case the rule exists to permit.

**Departure: the check is at the store, not at `definePlugin`.** Tying `Stores`
to `Resources` where both are declared was tried first and produced a good error
— and then silently passed for a store returned by a generic helper, while
rejecting the byte-identical store written inline. The two halves arrive from
two different properties, and `Stores` quietly falls back to its default when
inference does not resolve; `NoInfer` did not help, and moving the check to
`defineApp` did not either. A check that depends on how the expression was
written is worse than no check, because it reads as enforced. Naming the schema
on the store puts both halves at one inference site, where the constraint is
ordinary and holds.

Still unenforced: `returns` naming a resource whose declared output is a summary
fails on the client rather than at the action, and a typo in `resourceType`
projects under a topic nobody is subscribed to.

→ `praxem-resource-projection-contract.md`

---

## What this removed

- `createPraxem({ jobs })`, and the factory-taking-a-half-built-runtime that came
  with it. A driver receives the callback into Praxem when the process starts
  consuming, so there is no cycle left to close.
- `todoJobs({ consume })`, `TodoRuntimeOptions`, and every other flag telling
  application code which process it is in.
- `closeIfPossible` — the duck-typed cleanup that existed because queues were not
  part of the lifecycle.
- `worker.ts`, for any application that has not split yet.

Not removed: a transaction runner that spans an inference call. That is item 6.

## What it added

- `defineService`, `ServiceKind`, and `services` on `defineApp`.
- `defineRunner` with `consume` alongside `enqueue`, `runners` and
  `defaultRunner` on `defineApp`, and `{ runner }` on a schedule.
- `principal` on `defineApp`, with `createPraxem({ principal })` as the override.
- `start()` / `run()` / `work()` / `startCombined()` / `mount()`, and `praxem.role`
  reporting which one opened it. A runtime refuses a second entry point asking
  it to change role or runner set, rather than silently keeping the first.
- `serves` on `resourceStore`, and the compile-time guarantee that follows from
  it. It began on `memoryStore`; when that was deleted it moved down to the
  primitive every store uses, which is where it should have been.
- A plugin's `store` as a function of the services it needs, and `defineApp`
  refusing an app that does not open them. A plugin that imported its own
  database client decided where the connection came from, which is how two
  plugins end up holding two pools the application never declared and the
  runtime cannot close. The annotation on the store's parameter _is_ the
  declaration, so it cannot drift from the use.

---

## The note this one now has to pass

`praxem-runtime-boundary.md` was written after items 1–5 shipped, from primary
documentation for systems that solved adjacent problems. It is the test future
API changes have to pass, and it lands three judgements on the surface above:

- **`mount()` is in the wrong package.** Host mounting belongs to a host
  adapter, not to generic core — and core currently reaches for
  `globalThis.process` to wire signals, which is the thing an adapter should
  own. The call site it proposes is `withPraxem(praxem, createServerEntry(...))`.
  The role split it enables is right; the home is not.
- **`Service` may be too broad a name.** "Service" means a domain or network
  boundary in most of the compared systems, and here it means an
  application-owned long-lived value. `Capability`, `ManagedResource` and
  `LifecycleResource` are the candidates. A rename, not a rethink — the
  behaviour is coherent.
- **`kind` is diagnostic only**, which is what it already says in `jobs.ts`
  after that comment was corrected. Recorded so it stays that way.

It also agrees with two choices made here: runners keyed by execution class
rather than flattening every workflow engine into one queue, and the journal
being gated on a crash model before it grows another method.

## What is still open

- **Driver options typing — now actually wrong, not just wrong in principle.**
  `JobOptions` declaration merging is global type state. The condition this note
  set for revisiting it was "if a second queue shape appears"; `runners` makes
  that shape reachable, so an app declaring BullMQ's `priority` and `attempts`
  offers them on a `{ runner: 'durable' }` schedule that cannot use them.
  Fixing it means per-runner option types threaded through `ctx.schedule`.
- **Declared rollback.** An action naming a compensation the runtime invokes after
  a failure is a saga step, and it has its own lifecycle questions: does it retry,
  what if it fails, does it hold the lease.
- **Nested entity normalization.** Forbid nesting, or teach `returns` to name
  paths.

Settled since this was written:

- **The non-consuming verb** is `start()`, which this note listed as a candidate.
  It preserves what a host already called and keeps `run()` honest as the
  combined default. `run()` and `work()` are mechanically identical — Praxem never
  served the HTTP — and both are kept because the name is what puts the process's
  role in the entry point where a reader looks for it.
- **An embedded host needs a non-blocking combined role**, which the first cut
  of these verbs did not have. Vite, TanStack Start and Next already own the
  process loop, so `run()` cannot be awaited and `start()` consumes nothing —
  leaving the day-one default unreachable for exactly the hosts most
  applications use. `startCombined()` opens and consumes without taking the
  loop; `mount(host)` wraps it, wires signals, and hands the host back.
- **A worker may take a subset of runners.** `work({ runners: ['durable'] })`,
  validated against the app so an unknown or enqueue-only class is an error at
  the entry point rather than a process that starts and consumes nothing.

---

## The order it landed in

| #   | item                                | state                                                                                                          |
| --- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 1   | Services and lifecycle              | built — `defineService`, `services`, ordered `storage → host → services → runners → app → plugins → consumers` |
| 2   | `principal` to `defineApp`          | built — `createPraxem({ principal })` overrides                                                                |
| 3   | The job driver to `defineApp`       | built as `runners`, plural, keyed by execution class                                                           |
| 4   | Roles                               | built — `start()` / `run()` / `work()`, and `praxem.role`                                                      |
| 5   | The store/resource relationship     | built at the store, via `serves`                                                                               |
| 6   | The invocation-oriented transaction | **opt-out built** — `action({ transaction: false })`; the default is unchanged, see below                      |

**Departure: an opt-out, not a new default.** What shipped is
`action({ transaction: false })`: an action whose body holds no transaction,
whose `ctx.invoke` calls commit on their own, whose store writes commit one at a
time with their projection, and whose schedules are persisted at the call. The
default stays one transaction per invocation, nested calls joining it, because
for short actions that is what makes writes, jobs and projection intent atomic
through a transactional outbox. A retry is made safe by explicit step keys
(`ctx.invoke(..., { requestKey })`), not by a journal or replay: those, and any
workflow engine, remain a separate design. The reasoning is in
`docs/internals.md`, "An invocation is not a transaction".

Item 6 is last for the reason given when this was written: it changes what the
runtime promises rather than where a thing is declared, and it wants the
execution journal decided first. That decision is now made — state is a log with
a reduction, and the journal replaces `IdempotencyStore` as a port. `paused` was
part of that design and has been withdrawn: an Action runs and ends, and waiting
for a human is an AI concern to be answered where Actions are exposed to a model
as tools — not a state every invocation pays for.
→ `praxem-runtime-boundary.md`, `praxem-execution-journal.md`

What the decision does **not** settle, and what gates the build: the journal
does not make two durable systems atomic. Appending `attempt.completed` and then
separately appending an outbox record recreates the dual write the design exists
to remove. An implementation must pick one publication boundary — the journal
and projection intent in one transactional store, the journal as the publication
source with publishers resuming from a durable cursor, or an idempotent
reconciler deriving missing intent from journal events and committed versions.
→ `praxem-execution-journal.md`
