# Praxem Invocation Lifecycle

> **An action returning does not complete an invocation. Invocation success occurs only after domain changes and projection intent cross a durable commit boundary. Client delivery is subsequently retryable and idempotent.**

## Why the simple action model is insufficient

```ts
const output = await action.execute(input, ctx)
return output
```

For Praxem, `execute()` returning means domain code has finished. It does not mean the invocation has finished. Action execution is one phase of a larger runtime-controlled lifecycle.

## Core invocation model

```text
Prepare
   ↓
Execute — plugin domain code and transient thread observations
   ↓
Validate — output schema and pending changes
   ↓
Commit — domain state, thread finalization, projection intent
   ↓
Complete
```

More concretely:

```text
action.execute()
      ↓
provisional domain result
      ↓
validate output and pending changes
      ↓
atomically commit domain changes,
authoritative thread events, and projection records
      ↓
CommitReceipt
      ↓
invocation completes for the caller

projection delivery continues independently
```

## Two separate state machines

Invocation and projection delivery state should not be collapsed.

### Invocation

```text
pending → executing → validating → committing → completed

Any pre-completion phase may become failed.
```

### Projection delivery

```text
pending → delivering → delivered
                  ↘ retrying → delivered
                             → dead-lettered
```

A `projecting` state should not block invocation completion if `invoke()` resolves once projection intent is durable. “Delivered” or “published” means successfully processed by the realtime backplane—not observed by every browser.

## Execution accumulates changes; it does not publish

```ts
async execute(input, ctx) {
  const todo = await ctx.resources.todo.update(
    input.todo.id,
    { status: "completed" },
  );

  return { todo };
}
```

During execution, Praxem accumulates an invocation-local change set. No canonical resource event is sent to clients.

```ts
type ChangeSet = {
  resources: ResourceChange[]
  invalidations: CollectionInvalidation[]
}

type ResourceChange =
  | {
      operation: 'create' | 'update'
      ref: ResourceRef
      value: unknown
      expectedVersion?: number
    }
  | {
      operation: 'delete'
      ref: ResourceRef
      expectedVersion?: number
    }
```

Committed changes receive authoritative versions and values from storage. Projection payloads must be built from committed state, not blindly from provisional action output.

## The commit boundary

> **A committed resource change must have a durable projection record that can eventually be delivered.**

The commit operation should persist, as atomically as the backing store permits:

- domain mutations;
- resource versions and deletion tombstones;
- collection invalidations;
- projection/outbox records; and
- authoritative thread completion and result events.

```text
┌──────────────────── COMMIT BOUNDARY ────────────────────┐
│ domain state │ versions │ thread finalization │ outbox │
└─────────────────────────┬───────────────────────────────┘
                          ▼
                    CommitReceipt
                          ▼
                 invocation completes
                          ▼
               projection worker retries
                          ▼
             WebSocket / topic subscribers
```

## Commit receipt and caller semantics

```ts
interface CommitReceipt<Output> {
  invocationId: string
  output: Output
  changes: readonly CommittedResourceChange[]
  projectionIds: readonly string[]
  committedAt: string
}
```

`runtime.invoke()` should resolve after domain commit and projection intent are durable. It must not wait for every connected client to receive a frame. A disconnected browser cannot make an action fail.

## Failure classes

| Phase             | Meaning                                                              | Safe response                                                |
| ----------------- | -------------------------------------------------------------------- | ------------------------------------------------------------ |
| Input/context     | Invocation cannot be prepared safely.                                | Fail before domain execution.                                |
| Execute           | Domain code throws or returns unsuccessfully.                        | Discard pending mutations; record durable failure state.     |
| Output validation | Returned output violates its schema.                                 | Fail before commit; emit no resource projection.             |
| Commit            | Pending state cannot be durably committed.                           | Fail the invocation; emit no projection, assuming atomicity. |
| Delivery          | Domain commit and outbox succeeded, but realtime publication failed. | Keep the invocation completed and retry projection only.     |

> **Before commit, retry only replay-safe work. After commit, retry projection—never the action.**

## External side effects limit retry safety

The lifecycle can roll back only changes controlled by its unit of work. It cannot undo arbitrary effects:

```ts
await chargeCard()
await sendEmail()
await externalService()
```

Work before commit is not automatically safe to retry. Praxem should initially avoid automatic action retries. Future support may require:

- action idempotency keys;
- effect outboxes;
- declared retry policies;
- durable step execution; or
- compensating operations.

Those features approach workflow-engine territory and should not enter the first spike accidentally.

## Store semantics must be honest

If `ctx.store.todos.update()` mutates Redis immediately, a later runtime `commit()` is fictional. If updates are pending, the store API must execute against an invocation-local unit of work or explicitly stage commands.

```ts
const todo = await ctx.resources.todo.update(id, patch)
// Contract: update is invocation-local until commit.
```

Holding a database transaction open while an action performs slow model calls or streams progress is generally undesirable. For the Redis Todo spike, staged mutations followed by a short atomic commit are likely cleaner than a long-lived transaction.

## Output and committed state

Action output and committed resources serve different purposes:

```text
execute() → provisional action output
commit()  → authoritative committed ChangeSet
```

Resource projections must come from committed state. The runtime may need to finalize action output using committed values when storage assigns versions, timestamps, defaults, or trigger-generated fields.

## Thread streaming has different guarantees

Thread parts can be visible during execution:

```text
Action: todos.execute [running]
Progress: "Searching..."
Progress: "Comparing..."
```

These are observations of work, not claims that canonical state committed.

Allowed during execution:

- progress and status text;
- draft text;
- intermediate results;
- useful reasoning artifacts; and
- tool activity.

Not allowed before commit:

- `resource.updated`;
- `resource.deleted`; or
- `collection.invalidated`.

The authoritative action completion and result should agree with the commit outcome. Ideally their durable thread events are included in the same commit as domain changes and projection intent. Otherwise a durable follow-up mechanism is required so a completed Todo cannot leave its thread permanently marked `running`.

## Full snapshots and deletion tombstones

Version-one resource projections should carry full snapshots. A client moving directly from version 4 to version 7 can safely replace its cached entity without replaying versions 5 and 6.

```ts
{
  operation: "update",
  ref: { type: "todo", id: "123" },
  version: 7,
  value: { id: "123", status: "completed", ... },
}
```

Deletes require explicit tombstones:

```ts
{
  operation: "delete",
  ref: { type: "todo", id: "123" },
  version: 8,
}
```

The normalized client removes the entity and invalidates affected collections. Version one should refetch collections rather than attempting magical filtered-membership updates.

## At-least-once, idempotent delivery

Projection delivery should be at least once. Resource versions make repeated or out-of-order snapshots safe:

```ts
if (incoming.version <= cached.version) {
  return // duplicate or stale
}

cache.set(incoming.ref, incoming.value, incoming.version)
```

Ordering is required per resource, not globally. Stable event IDs are still needed for thread events, collection invalidations, metrics, audit records, and consumer bookkeeping.

```ts
interface ProjectionRecord {
  id: string
  invocationId: string
  sequence: number
  topic: string
  tenantId: string
  payload: ProjectionPayload
}
```

## Concurrency and versions

Resource versions must protect writes, not merely label them. A pending update should normally carry an expected version:

```ts
{
  ref: { type: "todo", id: "123" },
  expectedVersion: 6,
  patch: { status: "completed" },
}
```

The Redis commit must compare and set or otherwise serialize writes. A mismatch becomes a commit-phase `RESOURCE_VERSION_CONFLICT`. Praxem should not automatically rerun the action unless it is explicitly replay-safe.

## Multi-resource actions

An invocation may commit several resources as one logical unit where the backend supports it:

```text
Invocation inv_123
  todo:123 → v7
  user:456 → v12
```

Clients may receive those projections separately. Atomic multi-resource rendering is a deeper feature and should not be solved in version one.

## Authorization scope

Durable projection records should capture explicit tenant or audience scope when created. The worker should not infer security context only by parsing topic names. Authorization must also be enforced when clients join topics or replay thread and resource events.

## Errors and retryability

```ts
class PraxemError extends Error {
  code: string
  phase: 'input' | 'context' | 'execute' | 'output' | 'commit' | 'projection' | 'protocol'
  retryable: boolean
}
```

Domain errors such as `TODO_ALREADY_COMPLETED` differ from infrastructure errors such as `STORE_UNAVAILABLE`, `INVALID_ACTION_OUTPUT`, and `PROJECTION_UNAVAILABLE`. Retryability belongs to the failure, but the commit boundary ultimately determines what may be retried safely.

## Concrete Redis Todo spike

Do not generalize the persistence contract first. Prove it concretely:

1. Persist the user message and start an assistant/action part.
2. Execute the action against invocation-local pending changes while streaming progress.
3. Validate the returned output and pending resource changes.
4. Run a short Lua-backed commit that mutates the Todo, checks and increments its version, appends resource and collection projection records, and appends authoritative thread completion events.
5. Return a `CommitReceipt` and resolve `runtime.invoke()`.
6. Let an independent projection consumer push durable records to topic subscribers.
7. Have clients apply snapshots idempotently and refetch invalidated collections over HTTP.

If the WebSocket server crashes after commit, the Todo remains completed, the invocation remains successful, and pending stream records are delivered after restart. The action—and any AI work inside it—is not executed twice.

## Three levels of truth

```text
1. Execution state
   "The work is happening."

2. Canonical domain state
   "The work durably changed the application."

3. Client projection state
   "This UI has observed the change."
```

These states are related but not identical. HTTP remains the canonical read path. WebSocket projection accelerates convergence but is not itself the source of truth.

## Core invariants

1. **An action returning does not complete its invocation.**
2. **Invocation success occurs when domain changes, authoritative thread completion, and projection intent are durably committed.**
3. **Client delivery is asynchronous, at least once, retryable, and idempotent.**
4. **Canonical resource projections never escape before commit.**
5. **Before commit, retry only replay-safe work; after commit, retry projection—never the action.**
6. **Domain effects outside Praxem's commit boundary are not implicitly replay-safe.**

## Open design questions

- How should failure thread events be persisted when no successful domain commit exists?
- What store/commit contract can span Redis, Postgres, Mongo, Prisma, and Drizzle without pretending they share identical transaction semantics?
- Should action output be finalized from committed values when timestamps, versions, defaults, or triggers change it?
- What delivery acknowledgement does the projection consumer require before advancing its cursor?
- How are dead-lettered projections inspected, repaired, or replayed through Praxem Devtools?
- Which external effects, if any, should Praxem eventually model as durable steps?

## Conclusion

This lifecycle should become a foundational Praxem design. It converts automatic publication from a convenience callback into a reliable systems guarantee, prevents duplicate domain and AI work after delivery failures, and cleanly separates execution, canonical state, and client observation.
