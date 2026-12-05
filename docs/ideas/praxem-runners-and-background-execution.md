# Praxem Runners and Background Execution

Background execution should be a hosted invocation concern, not an Action concern.

> **An Action defines domain work. Host policy decides where and when an invocation runs. A Runner transports execution requests. Praxem owns invocation semantics.**

The same Action definition should be usable through an inline host, BullMQ, Temporal, Cloud Tasks, SQS, a plain worker, or another compatible execution host without importing those systems into plugin code.

This does **not** mean every Action is universally executable everywhere. An Action may require facilities that a worker does not provide. The accurate invariant is:

> **Actions are runner-agnostic, but only executable on hosts satisfying their required capabilities.**

## Core concepts

```text
Action
= definition of domain work

Invocation
= durable request and eventual outcome

Attempt
= one worker's fenced effort to execute an Invocation

Runner
= transport and hosting mechanism for execution attempts

Execution Policy
= host decision about placement, durability, retries, and deadlines
```

The end-to-end flow is:

```text
client / thread / scheduler
           ↓
create Invocation + dispatch intent atomically
           ↓
dispatch worker
           ↓
Runner transports invocation ID
           ↓
worker requests a fenced Attempt
           ↓
Praxem resolves a compatible execution context
           ↓
Action executes
           ↓
Praxem validates and atomically commits
domain state + thread result + projection intent + completion
           ↓
projection workers deliver independently
```

BullMQ, Temporal, SQS, and other runners must not call plugin Actions directly. They call back into Praxem's invocation runtime.

## Todo plugin remains ordinary

```ts
export const todos = definePlugin({
  id: 'todos',

  resources: {
    todo: defineResource({
      schema: TodoSchema,
      key: 'id',
    }),
  },

  parts: {
    progress: definePart({
      schema: z.object({
        todoId: z.string(),
        progress: z.number().min(0).max(1),
        message: z.string(),
      }),
    }),

    result: definePart({
      schema: z.object({
        todoId: z.string(),
        summary: z.string(),
      }),
    }),
  },

  actions: {
    create: createTodo,
    execute: executeTodo,
    delete: deleteTodo,
  },
})
```

Nothing here mentions BullMQ, Temporal, queues, cron, or background execution.

## Corrected `todos.execute`

The Action should use only capabilities supplied by its execution context. Its resource mutation remains pending until Praxem commits the invocation. Progress may be streamed during execution, but the authoritative result and resource projection belong to the commit lifecycle.

```ts
export const executeTodo = defineAction({
  id: 'todos.execute',

  context: composeActionContext(todoExecutionContext, progressContext()),

  input: z.object({
    todo: resourceRef('todo'),
  }),

  output: z.object({
    todo: TodoSchema,
    summary: z.string(),
  }),

  async execute(input, ctx) {
    const current = await ctx.resources.todo.get(input.todo.id)

    await ctx.progress.write(
      todos.parts.progress({
        todoId: current.id,
        progress: 0.1,
        message: 'Starting task',
      }),
    )

    const stream = await ctx.executor.execute(current, {
      signal: ctx.signal,
      idempotencyKey: ctx.invocation.id,
    })

    let summary = ''

    for await (const event of stream) {
      if (event.type === 'progress') {
        await ctx.progress.write(
          todos.parts.progress({
            todoId: current.id,
            progress: event.progress,
            message: event.message,
          }),
        )
      }

      if (event.type === 'result') {
        summary = event.summary
      }
    }

    const completed = await ctx.resources.todo.update(
      current.id,
      {
        status: 'completed',
        summary,
      },
      {
        expectedVersion: current.version,
      },
    )

    return {
      todo: completed,
      summary,
    }
  },
})
```

Important corrections from the simpler example:

- The input schema typo is fixed (`z.object`).
- `ctx.resources.todo.update()` is defined as an invocation-local staged mutation, not an immediate canonical write.
- The Action does not write its authoritative result part. Praxem finalizes the result after validation and commit.
- Progress uses a generic progress facility that may bridge into a thread when one exists. Headless cron invocations need not have a thread.
- External executor calls receive the invocation ID as an idempotency key when supported.
- The update carries an expected resource version to prevent stale concurrent commits.

## Do not project `status: "running"` from the same uncommitted Action

The original example staged:

```ts
todo.status = 'running'
// long execution
todo.status = 'completed'
```

If both mutations belong to one invocation commit, clients will never canonically observe `running`; only the final committed state is projected. Publishing `running` early would violate the rule that canonical resource changes cannot escape before commit.

For the first Todo spike:

- invocation and thread state should show `queued` and `running`;
- the Todo resource should remain in its last canonical state until the Action commits; and
- the final resource projection should move the Todo to `completed`.

If the product later requires canonical `Todo.status = "running"`, that is a separate committed transition or explicit checkpoint with its own retry and recovery semantics. It should not be smuggled out as an execution progress event.

## Context requirements determine compatible hosts

The Action remains unaware of runners, but its required capabilities constrain placement.

```ts
type ActionRequirements = {
  contexts: readonly ContextProviderId[]
  resources: readonly ResourceAdapterId[]
}

type WorkerCapabilities = {
  contexts: readonly ContextProviderId[]
  resources: readonly ResourceAdapterId[]
  runtimeVersion: string
}
```

Dispatch must reject incompatible placement before work reaches a queue. For example, an Action requiring HTTP cookie mutation cannot run on a headless worker unless the host supplies a meaningful equivalent.

Session mutation should therefore be an optional interactive capability. Durable invocation identity is separate from a mutable browser session.

## Application config declares execution infrastructure

```ts
export const app = defineApp({
  plugins: [authPlugin, todos],

  runners: {
    interactive: inlineRunner(),

    background: bullMQRunner({
      queue,
    }),
  },

  executionPolicy: defineExecutionPolicy({
    choose({ request, requirements, principal }) {
      // Host-controlled placement and authorization.
      return selectCompatibleRunner(request, requirements, principal)
    },
  }),
})
```

Later, the host may change the implementation:

```ts
runners: {
  interactive: inlineRunner(),

  background: temporalRunner({
    client: temporal,
    taskQueue: "praxem",
  }),
}
```

The Todo plugin does not change. However, the host must still verify compatible contexts, Action versions, network access, secrets, and data residency.

## Clients request work, not infrastructure

```ts
const thread = client.thread(todo.threadId)

await thread.send({
  parts: [
    {
      type: 'resource',
      resource: {
        type: 'todo',
        id: todo.id,
      },
    },
    {
      type: 'command',
      action: 'todos.execute',
      input: {
        todo: {
          type: 'todo',
          id: todo.id,
        },
      },
    },
  ],
})
```

The client must not select `bullmq`, `temporal`, a queue name, or a worker pool. It may request an execution class such as `background`, but the host authorizes and resolves that intent through execution policy.

```ts
type ExecutionClass = 'interactive' | 'background' | 'durable'
```

## Prefer `start()` as the primitive API

Local versus remote execution and “what the caller waits for” are separate choices. The foundational API should create an invocation and return a handle:

```ts
const handle = await runtime.start(
  'todos.execute',
  {
    todo: {
      type: 'todo',
      id: todo.id,
    },
  },
  {
    executionClass: 'background',
    requestKey,
    thread: {
      threadId,
      messageId,
      actionPartId,
    },
  },
)
```

Convenience APIs can then be layered on top:

```ts
runtime.invoke(...)   // start, then await committed result
runtime.dispatch(...) // start, then return the handle
```

Either API may use a local or remote Runner. `invoke()` must not mean “local” and `dispatch()` must not be the only durable path.

## Invocation creation requires a durable dispatch intent

This naïve sequence contains a dual-write failure:

```text
persist invocation
enqueue invocation ID
```

If persistence succeeds and enqueue fails, the invocation is stranded. Praxem should atomically create:

```text
Invocation inv_123
+
DispatchIntent dispatch_123
```

A dispatcher then submits the invocation ID to the selected Runner and retries submission independently.

```text
create invocation + dispatch intent
──────────── atomic commit ────────────
                 ↓
          dispatch worker
                 ↓
          runner.submit(inv_123)
```

Runner submission state is separate from invocation outcome and projection delivery.

## Durable invocation record

The invocation must contain serializable, versioned information sufficient to reconstruct execution. Live facilities are never persisted.

```ts
type InvocationRecord = {
  id: InvocationId

  action: {
    id: string
    version: string
  }

  input: {
    schemaVersion: number
    value: unknown
  }

  invocationContext: {
    schemaVersion: number
    value: unknown
  }

  authority: {
    actor: PrincipalRef
    subject: PrincipalRef
    tenant: TenantRef
    grant?: DurableGrantRef
  }

  thread?: {
    threadId: string
    messageId: string
    actionPartId: string
  }

  executionClass: ExecutionClass
  appRevision?: string
  state: InvocationState
  createdAt: string
}
```

The record must not contain database handles, model clients, functions, sockets, `AbortController` instances, or mutable browser sessions.

Action and context versioning is necessary because queued work may execute after a deployment. Praxem must define whether old invocations are compatible, migrated, pinned to a worker revision, or failed explicitly.

## Queue payloads should normally contain only the ID

```json
{
  "invocationId": "inv_123"
}
```

Benefits include smaller queue payloads, reduced sensitive-data exposure, easier migrations, retry consistency, and Runner portability. The `InvocationStore` remains canonical.

Reference-only payloads assume every worker can reach that store. Advanced cross-region or isolated deployments may eventually require a signed invocation envelope, but that should not complicate the first spike.

## BullMQ adapter

```ts
const runner = bullMQRunner({ queue })

await queue.add('praxem.invocation', {
  invocationId: 'inv_123',
})
```

Worker:

```ts
new Worker('praxem', async (job) => {
  await runtime.runAttempt({
    invocationId: job.data.invocationId,
    runnerId: 'bullmq',
    workerId,
  })
})
```

BullMQ transports the invocation ID and may redeliver it. Praxem owns context resolution, Action lookup, attempts, validation, commit, projection intent, error classification, and authoritative thread state.

## Temporal adapter

A shallow adapter can start a workflow keyed by invocation ID:

```ts
await temporalClient.workflow.start(praxemInvocationWorkflow, {
  args: [invocation.id],
  workflowId: invocation.id,
  taskQueue: 'praxem',
})
```

The workflow invokes an Activity that calls `runtime.runAttempt()`.

```text
Temporal
= durable scheduling and redelivery host

Praxem
= invocation, attempt, commit, thread, and projection semantics
```

This boundary must be explicit because Temporal and Praxem can otherwise both attempt to own retries, timeouts, and cancellation. A deeper Temporal adapter may eventually delegate more orchestration semantics, but background Action execution should not decide the design of a future Praxem Workflow abstraction.

## Attempts, leases, and fencing

Invocation ID alone does not prevent duplicate execution. Two workers may overlap when a lease expires while the original worker is merely slow or partitioned.

Every execution must be represented by a fenced Attempt:

```ts
type InvocationAttempt = {
  id: AttemptId
  invocationId: InvocationId
  runnerId: string
  workerId: string
  fence: number
  leaseUntil: string
  state: AttemptState
}
```

```text
Worker A claims fence 4
Worker A pauses
lease expires
Worker B claims fence 5
Worker A resumes and attempts commit with fence 4
→ Praxem rejects the stale commit
```

Leases require renewal and enable recovery. Fencing prevents a stale worker from producing an authoritative Praxem commit. It does not undo external side effects that occurred before commit.

The defensible guarantee is:

> **Repeated Runner delivery may produce repeated attempts, but at most one authoritative Praxem commit.**

It is not a guarantee that arbitrary Action code executes physically once.

## External effects and idempotency

If a worker calls an external service and crashes before Praxem commits, a later Attempt may repeat that call. Praxem cannot make arbitrary external effects exactly once.

The Action can access:

```ts
ctx.invocation.id
```

and use it when the external system supports idempotency:

```ts
await payments.charge({
  amount: 100,
  idempotencyKey: ctx.invocation.id,
})
```

The default automatic retry posture should be conservative:

```ts
type ExecutionRetryPolicy =
  | { mode: 'never' }
  | { mode: 'safe'; maxAttempts: number }
  | {
      mode: 'idempotent'
      maxAttempts: number
    }
```

Retry policy is host configuration, not an unverified promise inferred from Action code.

## Worker context reconstruction

After claiming a fenced Attempt, Praxem:

```text
loads the Invocation
      ↓
checks Action and app revision compatibility
      ↓
finds the Action definition
      ↓
parses stored input and invocation context
      ↓
resolves current authority according to policy
      ↓
verifies worker capabilities
      ↓
constructs stores, progress/thread ports, executor, and signal
      ↓
executes the Action
```

The Action sees only its declared facilities. It does not receive queue jobs, Temporal handles, worker IDs, sockets, or native runner cancellation objects.

## Authority is not a serialized browser session

Background execution should distinguish:

```text
actor
= who requested the work

subject
= identity under which it executes

authority
= permissions resolved according to execution policy
```

Some jobs should re-check the initiating user's current permissions. Others may execute under a service identity or durable delegated grant. The invocation must retain an audit link to the actor without trusting a stale browser session.

Session mutation facilities should normally be unavailable on headless workers.

## Thread and headless progress

Not every background invocation has a thread. Cron, indexing, cleanup, and reconciliation jobs may be headless.

Praxem should always support operational invocation events and optionally bridge them into a user-facing thread:

```text
ctx.progress.write(...)
        ↓
durable invocation event
        ↓ optional thread bridge
typed progress part
        ↓
Redis Stream / backplane
        ↓
socket subscribers
```

When a thread exists, it can show:

```text
todos.execute — queued
todos.execute — running
Starting task — 10%
Comparing options — 70%
todos.execute — completed
```

The worker never writes to a local WebSocket. Authoritative thread completion is committed by Praxem, not declared by the Action or Runner.

## Cancellation is cooperative

Client cancellation first creates a durable request:

```text
cancellation requested
```

The Runner adapter may propagate it, while the Action observes only:

```ts
ctx.signal.aborted
```

Cancellation has meaningful outcomes:

```text
cancelled before execution
cancelled during execution
cancellation acknowledged
too late — already committing or committed
```

Sending a stop frame does not itself mean the invocation is cancelled. Once the commit boundary begins, cancellation may be rejected to avoid an unknown partial outcome.

## Separate lifecycle axes

Do not put every concern into one large status enum.

```ts
type InvocationState = 'pending' | 'executing' | 'committing' | 'completed' | 'failed' | 'cancelled'

type DispatchState = 'pending' | 'submitted' | 'retrying' | 'dead'

type AttemptState = 'claimed' | 'running' | 'lost' | 'failed' | 'committed'

type ProjectionState = 'pending' | 'delivering' | 'retrying' | 'delivered' | 'dead'
```

Runner-specific observations such as BullMQ waiting or Temporal scheduled should remain adapter diagnostics rather than canonical invocation states.

## Commit and completion

For the Redis Todo spike, prefer one atomic commit that records:

- the fenced Attempt and current Invocation state;
- expected resource versions;
- final Todo state;
- authoritative Action and result thread events;
- collection invalidations;
- resource projection records; and
- completed Invocation state and result.

After this commit succeeds, the invocation is completed. Projection delivery and Runner bookkeeping continue independently.

This is cleaner than leaving a generic `committed → completed` recovery gap with undefined finalization work.

## Invocation store transitions

The store must provide conditional, fenced transitions rather than unconditional setters such as `markCommitted()` or `fail()`.

```ts
interface InvocationStore {
  create(request: NewInvocation): Promise<CreateResult>

  claim(request: ClaimRequest): Promise<ClaimResult>

  renewLease(request: RenewLeaseRequest): Promise<RenewLeaseResult>

  transition(request: ConditionalTransition): Promise<TransitionResult>

  load(id: InvocationId): Promise<InvocationSnapshot>
}
```

The final commit must verify current state, Attempt ID, fencing token, cancellation state, Action compatibility, and expected resource versions atomically.

## Scheduling requires request idempotency

Invocation ID deduplicates Attempts for one Invocation. It does not prevent a scheduler retry from creating two different Invocations.

```ts
await runtime.start('todos.execute', input, {
  executionClass: 'background',
  requestKey: 'schedule:todo-42:2026-08-22',
})
```

The same request key within its defined scope should return the existing Invocation. Request idempotency and invocation execution idempotency are separate problems.

## Complete Todo flow

### 1. User requests execution

The thread runtime validates the command and asks host execution policy to select a compatible execution class.

### 2. Praxem creates durable intent

Atomically:

```text
Invocation inv_123
DispatchIntent dispatch_123
ActionPart queued
```

### 3. Dispatcher submits the ID

```json
{ "invocationId": "inv_123" }
```

### 4. Worker claims a fenced Attempt

```text
Attempt att_1
fence 1
lease active
```

Praxem updates operational and optional thread state to `running`.

### 5. Praxem reconstructs context and executes

The Action streams progress through `ctx.progress` and stages the final Todo mutation. No canonical Todo projection escapes yet.

### 6. Praxem validates

Praxem validates Action output and pending changes.

### 7. Praxem commits atomically

```text
verify fence and expected Todo version
Todo pending → completed
Todo version 6 → 7
ActionPart running → completed
ResultPart appended
resource.updated todo:42 v7 recorded
todos.list invalidation recorded
Invocation completed with stored result
```

### 8. Projection workers deliver

Clients receive a full versioned Todo snapshot and collection invalidation. Duplicate delivery is harmless.

### 9. Failures converge safely

- A dispatch failure retries the dispatch intent.
- A pre-commit worker loss may create a new fenced Attempt according to retry policy.
- A stale worker cannot commit with an old fence.
- A post-commit worker crash cannot cause the Action to commit again.
- A WebSocket failure retries projection delivery, not Action execution.
- External effects remain safe only when independently idempotent.

## Acceptance criteria

The Todo Action should pass the same behavioral tests through inline and remote hosts:

- equivalent committed domain result;
- equivalent authoritative thread events;
- compatible context reconstruction;
- duplicate Runner delivery handling;
- fenced stale-worker rejection;
- predictable cancellation behavior;
- Action-version mismatch handling;
- no dependency on process-local state;
- no canonical resource projection before commit;
- idempotent client convergence; and
- no Runner types exposed to plugin code.

## Core invariants

1. **Actions are runner-agnostic, not universally hostable. Required capabilities determine compatible hosts.**
2. **Runners transport invocation identity; Praxem owns invocation, Attempt, and commit semantics.**
3. **Every worker execution is a fenced Attempt. Invocation ID alone does not guarantee physical single execution.**
4. **Repeated Runner delivery may cause repeated Attempts, but at most one authoritative Praxem commit.**
5. **External effects outside Praxem's commit boundary require explicit idempotency.**
6. **Invocation creation and Runner submission are connected through durable dispatch intent.**
7. **Execution placement is host policy. Clients may request a class but cannot select infrastructure directly.**
8. **Context and Action-version compatibility are validated before execution.**
9. **Cancellation is cooperative and becomes authoritative only through a durable lifecycle transition.**
10. **Scheduling deduplicates Invocation creation separately from Attempt execution.**

## Scope for the first spike

Implement only:

- Redis-backed Invocation and dispatch records;
- an inline Runner and one BullMQ adapter;
- a dispatcher with retry and reconciliation;
- fenced Attempts with lease renewal;
- capability validation;
- thread-backed and headless progress;
- one atomic Redis Todo commit;
- full resource snapshots and collection invalidation;
- cancellation request and `AbortSignal`; and
- failure tests around every crash boundary.

Defer:

- a deep Temporal integration;
- signed invocation envelopes;
- cross-region workers;
- generalized durable workflows;
- automatic retries for arbitrary Actions;
- universal database transaction abstractions; and
- atomic multi-resource client rendering.

The goal is not to prove that every Runner is identical. It is to prove that Praxem preserves its invocation and commit semantics across two meaningfully different compatible hosts while the Todo plugin remains unaware of either.
