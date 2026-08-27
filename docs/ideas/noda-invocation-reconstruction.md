# Invocation reconstruction and host-independent execution

Status: proposed architecture and API, not a frozen specification.

## Purpose

Noda Actions should be executable from HTTP requests, Temporal Activities, BullMQ workers, SQS consumers, cron processes, CLIs, and custom hosts without wrapping each host library or duplicating application runtime wiring.

The core model is:

```text
prepare
→ transport Invocation ID
→ reconstruct
→ run or resume
```

The external host decides when and where to attempt execution. Noda owns the durable Invocation state and decides which phase is safe to advance.

The central invariant is:

> `prepare()` turns a request into durable work. `reconstruct()` turns durable work into a safe live execution handle. `run()` advances it from its current phase without repeating committed domain work.

## 1. Why reconstruction is the boundary

A background worker should not have to assemble:

```ts
createNodaHost({
  app,
  stores,
  threads,
  projections,
  context: {
    inference,
  },
});
```

That exposes Noda's internal subsystems and permits incompatible combinations. It also forces every worker framework to repeat application wiring.

Instead, each process constructs the same configured Noda application and reconstructs an Invocation by identity:

```ts
const invocation =
  await getNoda().reconstruct(invocationId);

return invocation.run();
```

The developer does not reconstruct `ctx`. Noda reconstructs the registered Action, current identity, context providers, stores, Thread writer, cancellation, tracing, and safe execution phase internally.

## 2. App definition versus Noda instance

Use two distinct concepts:

```text
App
= static plugin, Resource, Action, Part, and Thread-definition graph

Noda
= one operational instance of that App in a process
```

Application definition:

```ts
export const app = defineApp({
  id: "legal-app",
  version: "1",

  plugins: [
    auth,
    todos,
    documents,
  ],
});
```

Operational construction:

```ts
export function createNodaApplication() {
  return createNoda({
    app,

    persistence: redisPersistence({
      client: createRedis(),
    }),
  });
}
```

Per-process singleton:

```ts
let instance:
  | ReturnType<typeof createNodaApplication>
  | undefined;

export function getNoda() {
  return instance ??=
    createNodaApplication();
}
```

Web servers, workers, CLIs, and cron processes import the same constructor. They create process-local connections and facilities while sharing durable state through Redis or another persistence implementation.

`reconstruct` should be an instance method:

```ts
noda.reconstruct(invocationId)
```

not a static method:

```ts
Noda.reconstruct(invocationId)
```

The configured instance knows which App, persistence adapter, registered Actions, stores, and context providers are valid.

## 3. One cohesive persistence adapter

The default application API should not require individual ports:

```ts
createNoda({
  app,
  invocationStore,
  threadStore,
  outbox,
  idempotencyStore,
  backplane,
  transactionRunner,
  projectionStore,
});
```

Correctness depends on those facilities sharing compatible atomicity, cursor, fencing, and recovery semantics.

Prefer:

```ts
createNoda({
  app,

  persistence: redisPersistence({
    client: redis,
    prefix: "legal-app",
  }),
});
```

The cohesive Redis adapter internally supplies:

- Invocation storage;
- attempt leases and fencing;
- Thread storage and replay cursors;
- projection outbox;
- backplane;
- idempotency state;
- commit adapter;
- cancellation state.

A Postgres deployment can provide the same Noda persistence contract:

```ts
createNoda({
  app,

  persistence: postgresPersistence({
    db,
  }),
});
```

An advanced adapter-author API may expose the underlying ports, but normal application setup should not.

## 4. Preparing durable work

The request-facing process prepares an Invocation:

```ts
const invocation = await noda.prepare(
  todos.actions.execute,
  {
    todo: Todo.ref("todo_42"),
  },
  {
    principal,
    thread,
  },
);
```

Preparation should:

```text
resolve registered Action instance
    ↓
validate input
    ↓
authorize creation of the Invocation
    ↓
capture serializable Invocation context
    ↓
persist Invocation state = ready
    ↓
return stable Invocation identity
```

Nothing executes yet.

The returned handle can remain small:

```ts
interface PreparedInvocation<Output> {
  id: string;
  state: "ready";
  readonly _output?: Output;
}
```

The phantom output type lets an in-process caller preserve type information without serializing TypeScript types.

## 5. Durable Invocation record

Conceptually:

```ts
interface InvocationRecord {
  id: string;

  app: {
    id: string;
    version: string;
    fingerprint: string;
  };

  action: {
    id: string;
    version: string;
  };

  input: unknown;
  context: SerializedInvocationContext;

  state: InvocationState;

  rootInvocationId: string;
  parentInvocationId?: string;
  childKey?: string;

  activeAttempt?: {
    id: string;
    workerId: string;
    fence: number;
    leaseUntil: string;
  };

  output?: unknown;
  error?: SerializedError;

  commit?: {
    committedAt: string;
    receipt: string;
  };

  cancellationRequestedAt?: string;
  createdAt: string;
  updatedAt: string;
}
```

The Action input remains untrusted when read from storage and must be validated again before execution. Stored output must likewise be validated before being returned by reconstruction.

## 6. What context is serialized

Serialize identity and durable references:

```ts
interface SerializedInvocationContext {
  principalRef?: {
    type: "user" | "service" | "system";
    id: string;
  };

  organizationId: string;

  threadRef?: {
    id: string;
  };

  attributes?: Record<string, JsonValue>;
}
```

Do not serialize live facilities:

```text
database clients
model clients
functions
AbortController
ThreadWriter
WebSocket
logger instances
transactions
Temporal Activity context
```

This gives two explicit layers:

```text
Invocation context
──────────────────
serializable
durable references and identity

Execution context
─────────────────
live and process-local
resolved stores, writers, providers, signal, and tracing
```

## 7. Context reconstruction

When a process constructs the same App, it also constructs the same context-provider graph:

```ts
const todos = createTodosPlugin({
  inference: createContextProvider(
    ({ principal, signal }) => ({
      inference: createInferenceClient({
        principal,
        signal,
      }),
    }),
  ),
});
```

The model client is never stored in Redis. It is recreated in the process that executes the Invocation.

Plugin-specific serializable handles can use a typed resolver:

```ts
const connectionContext = defineInvocationContext({
  schema: z.object({
    connectionId: z.string(),
  }),

  async resolve(value, env) {
    return {
      connection:
        await env.connections.get(
          value.connectionId,
        ),
    };
  },
});
```

The plugin declares how a durable handle becomes a live facility. Arbitrary stored JSON must never be spread directly onto `ctx`.

## 8. Identity reconstruction and authorization

Do not blindly restore an old serialized Principal.

Persist a principal reference:

```ts
{
  principalRef: {
    type: "user",
    id: "user_7",
  },
  organizationId: "org_1",
}
```

At execution time:

```text
principal reference
    ↓
current auth provider
    ↓
current Principal and permissions
    ↓
Action authorization
```

A user who scheduled work yesterday but lost access today should not retain authority solely because yesterday's Invocation captured it.

Some applications may deliberately run as the initiating identity snapshot. That must be an explicit policy with auditable semantics, not the default consequence of serializing a session object.

## 9. Transporting Invocation identity

External hosts should transport only:

```json
{
  "invocationId": "inv_123"
}
```

Benefits:

- small payloads;
- less sensitive data in queues;
- one canonical record;
- current cancellation and authorization state;
- consistent schema migrations;
- host portability;
- no duplication of Noda state in Temporal, BullMQ, or SQS.

A portable serialized envelope may be supported for disconnected hosts, but Invocation-ID transport should be the recommended path whenever the worker can access Noda persistence.

## 10. Reconstructing an Invocation

Worker code:

```ts
const invocation =
  await getNoda().reconstruct(
    invocationId,
  );
```

Reconstruction performs read-only validation and live binding:

```text
load Invocation record
    ↓
verify App identity and version
    ↓
verify registered Action instance/version
    ↓
validate stored input and stored output if present
    ↓
resolve current identity and authorization context
    ↓
resolve plugin context providers
    ↓
locate Thread and causal metadata
    ↓
inspect durable phase
    ↓
return ReconstructedInvocation handle
```

Reconstruction itself should not claim a worker lease or execute domain code. That belongs to `run()`, allowing inspection and tooling without changing state.

## 11. The reconstructed handle

```ts
interface ReconstructedInvocation<Output> {
  readonly id: string;
  readonly actionId: string;
  readonly state: InvocationState;

  run(options?: {
    signal?: AbortSignal;
    workerId?: string;
    leaseMs?: number;
  }): Promise<Output>;

  refresh(): Promise<ReconstructedInvocation<Output>>;
}
```

The handle must not expose raw Action execution:

```ts
// Do not provide this.
invocation.action.execute(
  invocation.input,
  invocation.ctx,
);
```

It owns claiming, fencing, validation, authorization, context construction, execution, commit, projection, finalization, and result recovery.

The host controls when to attempt work. Noda controls how to advance it safely.

## 12. Invocation states

```ts
type InvocationState =
  | "prepared"
  | "ready"
  | "running"
  | "committing"
  | "committed"
  | "finalizing"
  | "completed"
  | "failed"
  | "cancelled";
```

The central retry boundary is:

```text
Before committed
→ execution may be retried if the attempt is safely recoverable

After committed
→ never rerun Action domain code
→ resume finalization only
```

`run()` means “advance safely from the durable phase,” not necessarily “call `action.execute()`.”

## 13. Run behavior

Conceptually:

```ts
async function run(invocation, options) {
  switch (invocation.state) {
    case "completed":
      return validatedStoredOutput(invocation);

    case "committed":
    case "finalizing":
      return finalize(invocation, options);

    case "failed":
      throw restoredFailure(invocation);

    case "cancelled":
      throw restoredCancellation(invocation);

    case "prepared":
    case "ready":
    case "running":
    case "committing":
      return executeRecoverably(
        invocation,
        options,
      );
  }
}
```

The actual implementation must handle ambiguous `committing` recovery through the commit adapter rather than assuming it is safe to execute again.

## 14. Invocation versus attempt

```text
Invocation
= one durable logical execution of an Action

Attempt
= one host process trying to advance that Invocation
```

One Invocation may have several attempts:

```text
Invocation inv_123
    │
    ├── attempt 1 — worker died
    ├── attempt 2 — lease expired
    └── attempt 3 — finalized
```

The host may retry attempts. Noda advances one durable Invocation.

## 15. Claims, leases, and fencing

A worker must claim an attempt before domain execution:

```ts
const claim = await persistence.invocations.claim(
  invocationId,
  {
    workerId: "worker_a",
    leaseMs: 30_000,
  },
);
```

The claim receives a monotonically increasing fence:

```ts
{
  attemptId: "attempt_5",
  fence: 5,
  leaseUntil: "...",
}
```

Why fencing matters:

```text
worker A receives fence 4
worker A stalls
lease expires
worker B receives fence 5
worker A wakes up
worker A attempts commit with fence 4
Noda rejects stale commit
```

A lease alone cannot prevent an expired but still-running process from modifying state.

Long-running execution must renew the lease or use a host heartbeat integration. Renewal is an internal execution concern; Action code continues to see only `ctx.signal`.

## 16. Atomic commit boundary

The strongest commit atomically persists:

```text
domain mutations
+ Resource versions
+ ChangeSet
+ projection intent
+ validated Action output
+ Invocation state = committed
+ active attempt fence
────────────────────────────────
one backend commit
```

Conceptually:

```ts
await commitAdapter.commit({
  invocationId,
  attemptId,
  fence,
  mutations,
  output,
  changes,
  projections,
});
```

There must not be a recoverable state in which domain data changed but the Invocation still appears safely executable.

Redis may implement this with a Lua script or an equivalent atomic strategy. Postgres may use one transaction. Prisma and Drizzle integrations must participate in the same backend transaction rather than publishing afterward.

## 17. Projection and finalization

`committed` means:

```text
domain state is durable
validated output is durable
projection intent is durable
```

It does not mean every client received the update.

After commit:

```text
ensure projection delivery is scheduled
finalize Thread Action Part/message
record attempt outcome
mark Invocation completed
return stored output
```

Projection delivery has an independent lifecycle:

```text
pending
→ delivering
→ delivered
→ retrying
→ dead
```

A WebSocket failure never causes Action domain code to execute again.

## 18. Crash recovery cases

### Worker dies before execution

```text
Invocation remains ready
lease expires if one was claimed
next worker claims and executes
```

### Worker dies during execution before commit

When all domain mutations participate in the Noda-managed transaction:

```text
transaction rolls back
lease expires
next worker retries
```

### Worker dies during commit

The atomic backend decides one of two durable outcomes:

```text
nothing committed
```

or:

```text
domain + Invocation + projection intent committed
```

The next reconstruction reads the outcome instead of guessing.

### Worker dies after commit

The next worker sees `committed` and resumes finalization without calling `action.execute()`.

### Worker dies after completion but before host acknowledgement

The host retries. Reconstruction sees `completed` and returns the stored output.

## 19. External side effects

Noda can protect domain state that participates in its commit adapter. It cannot automatically roll back arbitrary external effects:

```ts
await bank.charge(...);
await email.send(...);
await externalApi.createOrder(...);
```

If a worker dies after the remote service succeeds but before Noda records the result, the outcome is ambiguous.

External effects must use idempotency or reconciliation:

```ts
await payments.charge({
  amount,
  idempotencyKey:
    ctx.invocation.effectKey("charge"),
});
```

Conceptually:

```text
inv_123/charge
inv_123/confirmation-email
```

Noda may later provide a durable effect ledger. It must not promise exactly-once behavior against external systems that provide neither transactions nor idempotency.

The honest guarantee is:

> Noda prevents repeated committed domain transitions. External irreversible effects must be idempotent or explicitly reconciled.

## 20. Nested Action reconstruction

When an Action invokes another Action, the child needs its own durable Invocation identity:

```text
root inv_123
    │
    ├── child start
    ├── child execute-step:todo_7
    └── child finish
```

If the parent dies after a child commits, parent reconstruction must return the child's stored output rather than create a duplicate child.

Stable child identity can derive from:

```text
parent Invocation ID
+ semantic child key
```

Example:

```ts
await ctx.invoke(
  actions.executeStep,
  { todo: step.ref },
  { key: `step:${step.id}` },
);
```

The key expresses domain identity in a Resource-driven loop. It should not expose transaction or runner mechanics.

Automatic keys may be safe for simple sequential calls, but conditional, parallel, or versioned execution makes call-position inference dangerous. Start with explicit semantic keys where replay ambiguity exists.

This strengthens Action orchestration without introducing a Workflow abstraction.

## 21. Cancellation

Cancellation is phase-aware:

```text
ready
→ cancel without execution

running
→ persist cancellation request
→ abort current attempt
→ rollback if uncommitted

committed
→ too late to cancel domain transition
→ continue finalization
```

The external host signal and Noda's persisted cancellation state combine:

```text
Temporal cancellation
BullMQ shutdown
Thread stop
Noda cancellation request
        │
        ▼
combined AbortSignal
        │
        ▼
ctx.signal
```

## 22. Direct and background execution use one path

Normal request code remains convenient:

```ts
const result = await noda.invoke(
  todos.actions.complete,
  input,
  context,
);
```

Internally:

```ts
async function invoke(action, input, context) {
  const prepared = await noda.prepare(
    action,
    input,
    context,
  );

  const invocation = await noda.reconstruct(
    prepared.id,
  );

  return invocation.run();
}
```

Therefore there is one execution model:

```text
Direct invocation
─────────────────
prepare → reconstruct → run

Background invocation
─────────────────────
prepare → external host → reconstruct → run
```

## 23. Host examples

### Temporal

Caller:

```ts
const invocation = await noda.prepare(
  todos.actions.execute,
  input,
  context,
);

await temporalClient.workflow.start(
  executeInvocationWorkflow,
  {
    workflowId: invocation.id,
    taskQueue: "noda",
    args: [invocation.id],
  },
);
```

Workflow:

```ts
export async function executeInvocationWorkflow(
  invocationId: string,
) {
  return executeInvocationActivity(
    invocationId,
  );
}
```

Activity:

```ts
export async function executeInvocationActivity(
  invocationId: string,
) {
  const invocation =
    await getNoda().reconstruct(
      invocationId,
    );

  return invocation.run();
}
```

Database, model, network, and context resolution run inside the Activity environment rather than deterministic Workflow code.

### BullMQ

```ts
const invocation = await noda.prepare(
  todos.actions.execute,
  input,
  context,
);

await queue.add("noda", {
  invocationId: invocation.id,
});
```

Worker:

```ts
new Worker("noda", async job => {
  const invocation =
    await getNoda().reconstruct(
      job.data.invocationId,
    );

  return invocation.run({
    workerId: String(job.id),
  });
});
```

### SQS or custom host

```ts
const invocation =
  await getNoda().reconstruct(
    message.invocationId,
  );

await invocation.run({
  signal: shutdownSignal,
  workerId: consumerId,
});
```

No Noda-specific wrapper around the host library is required.

## 24. App and Action version compatibility

A worker may run a different deployment from the process that prepared the Invocation.

Reconstruction must verify compatibility:

```text
Invocation expects todos.execute v2
worker has todos.execute v1
→ do not execute
→ mark or report incompatible worker
```

An App fingerprint may derive from stable declared metadata:

- App ID and version;
- plugin IDs and versions;
- Action IDs and declared versions;
- input/output schema versions;
- required serialized-context contract versions.

Do not hash JavaScript function source or unstable schema serialization.

Applications need an explicit policy for compatible rolling deployments and migration of pending Invocations.

## 25. Proposed public API

```ts
interface Noda<App> {
  prepare<A extends Action>(
    action: A,
    input: ActionInputOf<A>,
    context: PrepareContext,
  ): Promise<PreparedInvocation<
    ActionOutputOf<A>
  >>;

  reconstruct<Output = unknown>(
    invocationId: string,
  ): Promise<ReconstructedInvocation<Output>>;

  invoke<A extends Action>(
    action: A,
    input: ActionInputOf<A>,
    context: PrepareContext,
  ): Promise<ActionOutputOf<A>>;
}
```

Status and cancellation may be available through an Invocation namespace:

```ts
await noda.invocations.get(invocationId);
await noda.invocations.cancel(
  invocationId,
  { principal },
);
```

The core execution path remains `prepare`, `reconstruct`, and `run`.

## 26. Implementation phases

### Phase 1: InvocationStore and records

- Add the durable Invocation record and state model.
- Add prepare/get/update operations.
- Persist validated input and serialized context.
- Add App and Action version metadata.
- Return stable Invocation IDs.

### Phase 2: reconstruction

- Add `noda.reconstruct(invocationId)`.
- Resolve and verify the registered Action instance.
- Validate stored data.
- Reconstruct current identity and context-provider facilities.
- Return a non-executable raw context to no caller.
- Add inspection-safe reconstructed handles.

### Phase 3: attempts and run

- Add claims, leases, lease renewal, and fencing.
- Implement phase-aware `run()`.
- Combine host and persisted cancellation signals.
- Store validated output and classified errors.
- Return stored completed results on host retries.

### Phase 4: atomic commit

- Commit domain mutations, Resource versions, output, projection intent, fence, and Invocation state atomically.
- Recover ambiguous `committing` records using backend receipts.
- Reject stale workers.
- Separate projection delivery from Action completion.

### Phase 5: nested Actions

- Persist parent/root relationships.
- Add stable semantic child keys.
- Return stored child outputs during parent replay.
- Prevent committed child duplication.
- Preserve Thread and causal context structurally.

### Phase 6: cohesive Redis persistence

- Bundle compatible Invocation, Thread, projection, backplane, fencing, and commit implementations.
- Reduce normal setup to `createNoda({ app, persistence })`.
- Keep individual ports as an advanced adapter API.

### Phase 7: migrate surfaces

- Make direct `invoke()` use prepare/reconstruct/run internally.
- Change jobs to transport Invocation ID only.
- Update Todo V2 background execution.
- Add Temporal, BullMQ, and plain worker examples without framework wrappers.

## 27. Required tests

### Reconstruction

- Unknown Invocation IDs fail safely.
- App and Action mismatches never execute domain code.
- Stored input and output are revalidated.
- Current identity and authorization are reconstructed.
- Raw `ctx` and Action implementation functions are not exposed.

### Concurrency

- Only one valid fenced attempt can commit.
- An expired worker cannot commit after a newer claim.
- Lease renewal keeps long attempts valid.
- Multiple hosts reconstructing the same Invocation converge on one outcome.

### Crash injection

Crash after each boundary:

```text
prepare
claim
context resolution
Action execution
output validation
commit start
commit completion
projection scheduling
Thread finalization
Invocation completion
```

Every recovery must either safely retry pre-commit execution or resume post-commit finalization.

### Host retry

- Temporal-style retry after commit returns stored output.
- Duplicate BullMQ delivery does not duplicate domain work.
- Worker death before commit permits safe recovery.
- WebSocket delivery failure retries projection, not Action execution.

### External effects

- Effect keys are stable across attempts.
- Duplicate attempts use the same external idempotency key.
- Ambiguous external effects are surfaced for reconciliation rather than called exactly-once.

### Nested Actions

- A committed child is not recreated when its parent resumes.
- Semantic child keys distinguish loop iterations.
- Parent/root/Thread context remains intact after reconstruction.

### Load and memory

- Large ready queues do not require loading all Invocation records into memory.
- Leases and completed outputs have explicit retention/index policies.
- Repeated reconstruction does not leak context-provider resources.
- Hot Invocation contention remains bounded and observable.

## 28. Observability

Useful fields:

```text
invocation.id
invocation.action_id
invocation.state
invocation.root_id
invocation.parent_id
attempt.id
attempt.worker_id
attempt.fence
attempt.lease_until
commit.receipt
projection.state
```

Useful metrics:

```text
invocation_prepared_total{action}
invocation_reconstructed_total{action,state}
invocation_attempt_total{action,outcome}
invocation_lease_expired_total{action}
invocation_stale_commit_rejected_total{action}
invocation_resume_total{action,phase}
invocation_duration_ms{action}
invocation_finalization_duration_ms{action}
```

Input, output, principal, and context payloads require explicit redaction policies.

## 29. Design boundaries

Do not turn reconstruction into:

- public manual `ctx` assembly;
- direct `action.execute()` access;
- a host-specific Runner wrapper requirement;
- blind rerunning of Action code;
- exactly-once claims for arbitrary external systems;
- storage of live clients or sessions;
- restoration of stale authorization without policy;
- a Workflow abstraction.

Actions continue to orchestrate Actions. External hosts schedule attempts. Noda owns durable Invocation semantics.

## North star

Request process:

```ts
const invocation = await noda.prepare(
  todos.actions.execute,
  input,
  context,
);

await externalHost.enqueue({
  invocationId: invocation.id,
});
```

Any worker process:

```ts
const invocation =
  await getNoda().reconstruct(
    invocationId,
  );

return invocation.run();
```

The host asks, “Please attempt to advance `inv_123`.”

Noda asks, “What durable phase is `inv_123` in, and what is safe to do next?”

That is the boundary that lets external hosts retry freely without endangering application domain state.

