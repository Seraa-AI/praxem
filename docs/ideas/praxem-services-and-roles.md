# Praxem Services and Process Roles

> **An application declares the long-lived things it needs. The runtime owns their lifecycle. An entry point chooses which work this process performs. Splitting one process into a web process and a worker must not require recomposing the application.**

This note is a design proposal, not a frozen API. It addresses two connected problems:

1. database pools, queues, and similar resources open connections but do not share one lifecycle contract; and
2. a full-stack application should consume its own jobs by default, while retaining a clean path to a separate worker later.

The goal is not to erase process boundaries. A separate process always needs an executable entry point somewhere. The goal is to make that entry point the only thing that changes when an application splits.

## The current asymmetry

Praxem currently has several ways for an application to supply something:

| Concern         | Declared by                    | Lifetime                             | Reaches Actions through    |
| --------------- | ------------------------------ | ------------------------------------ | -------------------------- |
| Plugin store    | plugin                         | factory called per invocation        | `ctx.store`                |
| Facility        | plugin/application composition | composed per invocation              | the facility's context key |
| Job queue       | `createPraxem({ jobs })`       | runtime-global, with special closing | `ctx.schedule`             |
| Runtime storage | `createPraxem({ storage })`    | explicit `start()` and `close()`     | runtime internals          |
| App and plugins | `defineApp` / `definePlugin`   | `onStart` and `onStop`               | lifecycle context          |

This is not merely aesthetic. It creates concrete gaps:

- a Postgres or Prisma store factory has nowhere natural to open and close its pool;
- a queue is closed through a queue-specific convention rather than the lifecycle used elsewhere;
- a queue factory may need the half-constructed runtime so its consumer can call `runJob`;
- application composition says where jobs are enqueued, while a second file separately describes how the same queue is consumed; and
- a development-only worker command can look like a production worker story even when the production build does not emit that entry point.

Memory implementations hide these gaps because they open nothing and live in one process.

## Plugins are not the unifying primitive

A database or queue could mechanically be represented as a plugin with only `onStart` and `onStop`. It should not be.

A plugin is a unit of domain capability. It owns Actions, Resources, Threads, middleware, and a stable identity. A connection pool has none of those properties. Treating infrastructure as a plugin would also make array position an implicit dependency declaration:

```ts
defineApp({
  plugins: [postgresPlugin, todosPlugin],
})
```

That says “Postgres must start first” only by convention. It still does not explain how the Todo plugin receives a typed store, and it makes duplicate plugin IDs and plugin-scoped policy apply to something that is not a domain plugin.

The shared concept is lifecycle, not plugin.

## Proposed primitive: a lifecycle-managed service

A service is a long-lived application dependency that opens once, is used many times, and closes once.

```ts
export interface Service<Value> extends LifecycleHooks {
  /** A diagnostic name used in lifecycle errors and traces. */
  readonly name: string

  /** Return the opened value. Throws if the service has not started. */
  (): Value
}

export function defineService<Value>(options: {
  name: string
  start(context: LifecycleContext): Value | Promise<Value>
  stop?(value: Value, context: LifecycleContext): void | Promise<void>
}): Service<Value>
```

The callable form is useful at the point of use:

```ts
const client = db()
```

It must not make lifecycle implicit. Using a service before it starts should fail immediately with an actionable error:

```text
Service "prisma" was used before it started. Add it to defineApp({ services }).
```

The application lists what it opens:

```ts
export const app = defineApp({
  plugins: [sessionPlugin, todosPlugin],
  services: { db },
  jobs,
  principal,
})
```

`principal` belongs here rather than on `createPraxem` for the same reason middleware does. The application already depends on its shape: `requireSession` reads `userId`, every Thread access policy takes a principal, every store scopes by `orgId`. How a request becomes a principal is part of what the application _is_; two deployments of one application resolve it identically. `createPraxem({ principal })` should remain as a deployment override — a test harness or an internal admin surface substituting one without rebuilding the app graph — exactly as host middleware wraps application middleware.

A named object rather than an array, so the application owns the instances and hands them to the helpers that need them:

```ts
services: {
  ;(db, queue)
}
```

That also avoids services becoming module-level singletons. A `defineService` exported from a module holds mutable state at module scope, so two runtimes in one process — which every test file creates, and which `singleton: false` exists for — would start it twice and let the first `close()` release the second's pool. When the application owns the instances, the runtime owns their lifetime.

The list is deliberately explicit. It makes “what does this application connect to?” answerable at the composition root. Automatic discovery from closures would be clever but unauditable, and it could silently omit a service until the first request.

The list may later support dependencies, but the first version should use declared order for startup and reverse order for shutdown. A service should not depend on incidental plugin ordering.

## Stores remain plugin-owned

Lifecycle symmetry does not imply ownership symmetry.

A store belongs to the plugin whose domain data it exposes. Its factory is still called per invocation so it can bind the principal and current transaction:

```ts
type StoreFactory<Stores> = (environment: {
  principal: Principal
  tx?: TransactionHandle
}) => Stores
```

The long-lived database client used by that factory is a service:

```ts
export const db = defineService({
  name: 'prisma',

  async start() {
    const prisma = new PrismaClient()
    await prisma.$connect()
    return prisma
  },

  stop(prisma) {
    return prisma.$disconnect()
  },
})
```

The Todo store binds the principal and returns the data access for this invocation:

```ts
export function createTodoStore(): StoreFactory<TodoStores> {
  return ({ principal }) => ({
    todos: createPrismaTodoStore({ client: db(), principal }),
  })
}
```

This preserves the useful properties of the current store API:

- principal scoping is established once rather than remembered by every Action;
- database access stays inside the store, so nothing else in the application holds a client;
- Actions continue to use `ctx.store.todos`; and
- change tracking can wrap the same `ResourceStore` contract.

The service owns the pool's lifetime. The store factory owns invocation scoping. Combining those responsibilities would either create a pool per invocation or make identity global; both are wrong.

What is deliberately absent is a transaction runner spanning the invocation. The next section says why.

## The transaction is over the invocation, not over the database

The current design wraps the entire action body in an application-supplied transaction:

```ts
await this.transactions.run(async (tx) => {
  /* the whole action, including any external call it makes */
})
```

`transaction.ts` describes the resulting guarantee as _everything the action wrote and everything it intends to publish commit together, or none of it does_. Two things make that promise unkeepable in a real deployment.

**It spans two systems.** The projection intent is appended to the outbox inside that block. With `storage: redis(url)` and a Postgres application store, one Postgres transaction now contains a Redis write. Nothing about that is atomic. The promise holds today only because the reference application keeps both in memory behind one runner.

**It spans work that is not a database operation.** `todos.execute` takes about twenty seconds, most of it waiting on a model. Prisma's interactive transactions time out after five by default, and raising the limit is worse than failing: it pins a connection and holds locks for the duration of an inference call, which collapses a pool under any concurrency.

So the boundary should not be a database transaction. It should be the invocation.

> **Praxem manages the lifetime of an Action invocation. It does not manage the correctness of a database.**

Isolation, locking, constraint enforcement and rollback are properties of the data layer, and the developer already knows where those live. A runtime that tried to own them would either dictate the data layer or lie about what it could deliver, and this design has already done the second by accident.

What Praxem owns instead is the process around the work:

- an attempt is claimed, fenced and leased;
- an outcome is either accepted or discarded;
- durable runtime state advances exactly once for an accepted outcome, however many times the attempt executed;
- projections publish only after that advancement, at least once, reconciled by version and cursor; and
- a failed attempt advances nothing and publishes nothing.

That is transaction _thinking_ — commit points, write-ahead intent, idempotent replay, monotonic state, fencing tokens — applied to invocation lifetime rather than to storage. It is the same promise the execution journal note argues for: **runtime advancement exactly once, not effect exactly once.**
→ `docs/ideas/praxem-execution-journal.md`

### What the application owns

Atomicity across several writes is the application's decision, expressed in the place that can honour it:

- **Inside one store call.** A store method may use its own transaction for its own burst of writes — short, local, and invisible to Praxem.
- **As a compensating Action.** A failed run records a failure transition rather than unwinding one, which is what the Todo plugin already does: `todos.execute` invokes `todos.start` and `todos.fail` as separate invocations precisely so their writes commit independently of the long run between them.
- **As a declared rollback, if the runtime offers one.** An Action could name a compensation the runtime invokes when it fails after partial effects. That is a saga step, and it belongs to the invocation model rather than to the store.

### What this costs, stated plainly

An Action that writes A, then writes B, then fails leaves A and B behind. The current design would have rolled both back — in the one configuration where its promise was true. Making the invocation the boundary trades an automatic rollback that mostly did not exist for an explicit compensation that always works.

It also makes a nested invocation being its own atom correct rather than a leak. ~~Today `ctx.invoke` does not propagate `tx`~~ — since then nested calls join their caller's transaction by default. What shipped from this section is the opt-out: `action({ transaction: false })` holds no transaction, and each call it makes is its own atom (`praxem-api-shape.md`, item 6's departure).

## Jobs remain application-owned

Jobs look superficially like stores because both use external connections. Their ownership is different.

An Action can schedule an Action owned by another plugin:

```ts
await ctx.schedule(billing.actions.charge, { invoiceId }, { delayMs: 5_000 })
```

When the job runs, the worker resolves its `actionId` against the whole application and invokes it through the same runtime as an HTTP request. The plugin that scheduled the job and the plugin that owns the target Action do not determine which queue carries it.

Therefore:

- stores are plugin-owned and live in composed facilities;
- scheduling is application-wide and remains on `BaseContext`; and
- the default queue is declared once on `defineApp`, not repeated in every plugin's options.

This also avoids adding a queue-options type parameter to every Action, Action factory, context, and plugin merely to type one options bag. The current declaration-merging approach for driver options is imperfect global type state. It should be revisited separately, without misrepresenting queues as plugin-owned. Core-owned portable options are preferable for the common case; named queues or driver-specific APIs may be justified when an application genuinely has more than one queue.

## A job driver owns enqueueing and consumption

The application should describe a queue once. The driver already knows its connection, queue name, retry policy, and job representation, so it should also know how to consume that queue.

Conceptually:

```ts
export interface JobQueue extends LifecycleHooks {
  readonly name: string

  enqueue(job: Job, options: EnqueueOptions): Promise<string>

  consume(run: (job: Job, jobId: string) => Promise<void>): JobConsumer | Promise<JobConsumer>
}

export interface JobConsumer {
  close(): Promise<void>
}
```

Note that the built object and the declaration are different shapes. `JobQueue.enqueue(job, options)` is what the runtime calls; the BullMQ sketch below writes `enqueue(queue, job, options)` because `defineJobQueue` is a _builder_ that threads the started value into each method. Worth stating, because reading the two side by side otherwise looks like an inconsistency.

The driver receives a callback into Praxem instead of capturing a half-built runtime in its constructor. This removes the queue/runtime construction cycle:

```ts
const consumer = await jobs.consume((job, jobId) =>
  runtime.runJob(job, { jobId }).then(() => undefined),
)
```

The runtime decides whether this process consumes. The driver decides how.

The consumer handle is a child lifecycle resource. Shutdown must stop accepting new jobs and drain or close active work before the queue connection, database pool, runtime storage, or projection machinery is released.

## One application, several process roles

Most full-stack applications should begin as one process:

```text
TanStack server process
├── mounts Praxem's HTTP handler
├── opens application services
└── consumes scheduled work
```

That should require no worker file and no queue-consumption flag hidden in application configuration.

Later, the same application may split:

```text
web process                         worker process
├── same app                        ├── same app
├── same storage                    ├── same storage
├── same services               ├── same services
├── mounts HTTP                     └── consumes jobs
└── enqueue only
```

The app graph must not change. Plugins, stores, services, storage, and job driver remain the same. Only the entry point selects the process role.

### Call-site-first API

The desirable call sites are:

```ts
await praxem.run() // default full-stack process: lifecycle plus consumption
await praxem.work() // worker process: lifecycle plus consumption, no HTTP host
```

A split web process also needs a way to open the runtime without consuming. `serve()` is attractive at the entry point but inaccurate in core because Praxem does not own the TanStack server; it only exposes a handler that the host mounts.

Candidates include:

```ts
await praxem.start() // lifecycle only; host owns waiting and shutdown
await praxem.run({ consumeJobs: false }) // accurate, but turns a role into a flag
await praxem.run({ role: 'web' }) // explicit, but introduces a role vocabulary
await praxem.host() // concise, but potentially unclear
```

The names should not be frozen until the following complete entry points have been prototyped:

- a TanStack development server that handles HTTP and jobs;
- a production web entry that enqueues but does not consume;
- a standalone BullMQ worker;
- a Temporal worker, whose worker lifecycle is not necessarily the same as a queue consumer; and
- tests that start and stop a runtime without installing process signal handlers.

The invariant matters more than the final verbs:

> **Process role is selected at the entry point, never baked into a plugin, service, job driver, or environment-dependent branch inside application composition.**

An environment variable may choose which entry point a deployment runs. It should not silently change what importing the application means.

## Why a worker entry point sometimes still exists

A separate operating-system process must execute something. No lifecycle abstraction removes that fact.

For a day-one full-stack application, the combined role means there is no `worker.ts`. When independent scaling, CPU isolation, Temporal, or deployment topology requires a separate process, a small entry point is honest:

```ts
import { praxem } from './runtime'

await praxem.work()
```

The file contains no second app graph and no queue wiring. It only declares the role of this process.

A future `praxem work` CLI could own this conventional entry point, as Next or Nuxt own framework entry points. That is worthwhile only when Praxem can define app discovery, build output, environment loading, source maps, signals, and shutdown semantics consistently. Until then, a one-line application entry is less magic.

A `tsx` development script is not a production design. If the reference application demonstrates a separate worker, its production build must emit the worker entry and its documentation must show how the deployed process starts it.

## Running the example with nothing installed

`redis(process.env.REDIS_URL ?? null)` gives a deployment one switch, where `null` is in-memory and says so at boot. Prisma has no equivalent: there is no in-memory Postgres, so a reference application whose store is Prisma cannot be run by someone who has just cloned it.

Two honest options, and the choice belongs to the example rather than to the runtime:

- **Keep a memory store behind the same `ResourceStore` interface** and select it when `DATABASE_URL` is absent, mirroring the storage switch. The application then demonstrates both, at the cost of two store implementations to keep in step.
- **Require Postgres**, with a compose file. Fewer moving parts and a more honest demonstration of a real store, at the cost of a newcomer needing infrastructure before `pnpm dev` does anything.

Whichever is chosen, the failure must be loud at boot. A store that silently falls back to memory would reproduce exactly the defect the storage switch was designed to refuse.

> **Decided: require Postgres.** `apps/docker` carries the compose file and
> `apps/todo-start` is Prisma against it, with no fallback. `memoryStore` is
> deleted from core rather than kept for the example — two implementations means
> the one nobody runs is the one that diverges, and it was only ever there to
> prove the interface before there was a real store to prove it with. Missing
> `DATABASE_URL` fails at boot and names the command to run.
>
> The store also carries **no transaction runner**, which follows from the same
> argument this note makes about the boundary: `todos.execute` waits about twenty
> seconds on a model, and a runner spanning the invocation would hold a Postgres
> connection for all of it. The plugin compensates instead — `todos.start` and
> `todos.fail` are separate invocations for exactly that reason. `createRuntime`
> warns that there is no runner, which is the correctness limit being stated
> rather than discovered.

## Lifecycle ordering

The proposed nesting is:

```text
runtime storage
  application services
    application
      plugins
        process-role resources (for example, a job consumer)
```

Startup follows that order. Shutdown reverses it:

```text
stop job consumer
  stop plugins
    stop application
      stop services
        stop runtime storage
```

This gives plugin hooks a working database and queue, and it stops new jobs before releasing anything a running job may need.

The lifecycle implementation must guarantee:

- exactly-once start for one live runtime, including concurrent callers;
- idempotent, shared shutdown for concurrent signals and explicit `close()` calls;
- rollback of every successfully started inner resource when a later start fails;
- reverse-order cleanup;
- an abort signal for startup and shutdown coordination;
- cleanup errors that do not prevent later resources from being released;
- no new invocations after shutdown begins; and
- a clear policy for draining versus force-closing active jobs.

Process signal handling belongs at the long-running entry-point helper, not in `start()`. Embedded hosts and tests must be able to own signals themselves.

## BullMQ sketch

The exact adapter API remains to be designed, but the application-facing shape should be close to this:

```ts
export const jobs = defineJobQueue({
  name: 'bullmq:praxem-jobs',

  async start() {
    return new Queue('praxem-jobs', { connection })
  },

  enqueue(queue, job, options) {
    return queue
      .add(job.actionId, job, {
        delay: options.delayMs,
        jobId: options.key,
      })
      .then((queued) => String(queued.id))
  },

  consume(run) {
    const worker = new Worker('praxem-jobs', (queued) => run(queued.data, String(queued.id)), {
      connection,
      concurrency: 4,
    })

    return { close: () => worker.close() }
  },

  stop(queue) {
    return queue.close()
  },
})
```

The important properties are:

- the queue name and connection are not restated in application consumer code;
- construction does not require a runtime;
- the consumer receives the runtime callback when the process starts consuming;
- queue and consumer failures are observable;
- consumer close precedes queue close; and
- the same driver is usable by the combined and split roles.

BullMQ's at-least-once delivery still requires Praxem's invocation idempotency and lease rules. Lifecycle management does not replace execution correctness.

## Pressure tests

The design should not land until these cases have executable tests.

### Startup and rollback

1. Storage starts before services.
2. Services start in declaration order.
3. App and plugin hooks can use already-open services.
4. A failure at any stage closes only what successfully opened, in reverse order.
5. A service used before start produces a named, actionable error.
6. Two concurrent starts do not open two pools or two consumers.

### Shutdown

1. A worker stops accepting jobs before closing runtime dependencies.
2. In-flight work follows a documented drain timeout and cancellation policy.
3. Two signals plus an explicit `close()` share one close operation.
4. One failing stop hook does not skip remaining cleanup.
5. Starting while closing, and starting after close, have deterministic errors.

### Process topology

1. One full-stack process can enqueue and consume without a worker entry.
2. A split web process never consumes.
3. A split worker exposes no HTTP surface merely because it imports the same runtime.
4. Two workers do not execute one invocation concurrently.
5. A projection produced by the worker reaches a browser connected to another process.
6. Cancellation initiated through the web process reaches work held by the worker.
7. The production build emits every configured entry point.

### Invocation lifetime

1. An Action that runs for twenty seconds and writes twice holds no database transaction for its duration.
2. An Action that writes and then fails advances no durable runtime state and publishes nothing, even though its writes remain.
3. A compensating Action invoked after a failure commits independently of the failed run.
4. A nested invocation is its own atom, and its failure does not silently undo its parent's writes.
5. Projection intent is never claimed to be atomic with an application write that lives in a different system.
6. A store that uses its own transaction internally is invisible to the runtime.

### Context and typing

1. Every Action retains typed `ctx.schedule(action, input)`.
2. Scheduling across plugin boundaries remains legal.
3. Store facilities remain local to the plugin that declares them.
4. Installing six plugins does not require repeating the same queue six times.
5. Applications with two genuinely distinct queues have an explicit routing story rather than relying on global type augmentation.

## Recommended direction

1. Add an explicit `Service<Value>` primitive and run services through the existing lifecycle.
2. Keep stores plugin-owned, but let store factories depend on application services such as a Prisma client. Database access stays inside the store; nothing else in the application holds a client.
3. Move the transaction boundary from the database to the invocation. Praxem manages the lifetime of an Action; the developer owns isolation, and expresses atomicity inside a store call or as a compensating Action.
4. Move the job driver from `createPraxem` to `defineApp`; job execution is an application concern, while storage and principal resolution remain deployment concerns.
5. Let the job driver describe both enqueueing and consumption without capturing the runtime during construction.
6. Make the combined full-stack role the day-one default. Splitting must change only entry points.
7. Keep the non-consuming web API provisional until complete TanStack, BullMQ, and Temporal call sites establish the right vocabulary.
8. Remove queue-specific cleanup conventions once queues participate in the general lifecycle.
9. Move `principal` to `defineApp`, leaving `createPraxem({ principal })` as a deployment override.
10. Treat a separate worker script as a deployment entry point, not as application wiring, and compile it for production whenever the example advertises it.

This yields one composition model without pretending every dependency has the same ownership:

```text
plugin       owns domain stores and facilities
application  owns long-lived services, job routing, identity resolution,
             and where its own writes are isolated
deployment   owns durable storage and process entry points
runtime      owns startup, invocation lifetime, and shutdown correctness
```
