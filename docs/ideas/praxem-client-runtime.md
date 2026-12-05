# Praxem Client Runtime

The server owns canonical application state. The client owns a local materialized view that must make distributed state feel immediate, coherent, typed, and local without pretending it is the source of truth.

> **The Praxem client maintains scoped local projections, reconstructs them from canonical snapshots, and advances them with ordered realtime events.**

This is more precise than calling the client a WebSocket client or a generic cache.

```text
                         SERVER
                           │
           ┌───────────────┴────────────────┐
           │                                │
      HTTP snapshots                realtime projections
      + snapshot cursor             + ordered cursors
           │                                │
           └───────────────┬────────────────┘
                           ▼
                    schema validation
                           ▼
                  Praxem Client Runtime
                           │
          ┌────────────────┼─────────────────┐
          │                │                 │
          ▼                ▼                 ▼
      Entity Store    Collection Store   Thread Store
      normalized      refs + generations event reducer
          │                │                 │
          └────────────────┼─────────────────┘
                           ▼
               optimistic/local overlays
                           ▼
                       selectors
                           ▼
                          UI
```

## The client is a state runtime with transports

```ts
const client = createClient<typeof app>({
  http,
  realtime,
})
```

This creates more than two transport wrappers. It creates:

- normalized resource storage;
- collection membership and freshness tracking;
- ordered thread materialization;
- local optimistic overlays;
- subscription reference counting;
- snapshot hydration;
- schema validation;
- reconnect and replay coordination;
- authorization-scope isolation;
- selectors and framework-neutral subscriptions; and
- operational connection and error state.

The transports feed the runtime. React and other UI layers select from it.

## State domains should remain distinct

The initial client should separate at least five concerns:

```text
Entity Store
  canonical resource snapshots by scoped identity

Collection Store
  query result membership, freshness, and fetch generations

Thread Store
  snapshot + ordered event reduction + local pending overlay

Operation Store
  pending client requests, optimistic layers, acknowledgements, errors

Transport Store
  connection, subscriptions, cursors, reconnect, and protocol errors
```

Session/auth state may require another deliberately scoped store. It should not be treated as an ordinary globally reusable resource because login transitions and tenant changes must purge or replace protected projections.

This architecture should not become one giant generic cache with different key prefixes.

## Entity identity must include authorization scope

The simple key:

```text
todo:123
```

is insufficient when IDs can overlap across tenants, workspaces, environments, or authenticated subjects.

Use a scoped identity:

```ts
type EntityKey = {
  scope: CacheScope
  type: string
  id: string
}

type CacheScope = {
  app: string
  tenant?: string
  subject?: string
}
```

Its stable internal encoding might resemble:

```text
app:praxem-demo|tenant:org1|subject:user7|todo:123
```

The exact encoding is private. The important guarantee is that data from one authorization scope can never be reused accidentally in another.

On logout, tenant switch, or principal change, the client must either:

- destroy the old scoped client runtime; or
- explicitly evict all protected state belonging to the previous scope.

## Entity store

```ts
type EntityEntry<T> = {
  scope: CacheScope
  ref: ResourceRef
  version: ResourceVersion
  value: T
  receivedAt: number
}
```

Example:

```ts
entities = {
  'org1|todo:123': {
    version: 7,
    value: {
      id: '123',
      title: 'Research flights',
      status: 'pending',
    },
  },
}
```

The client parses every resource snapshot using the schema inferred from the app definition before storing it. Invalid frames are protocol errors; they must not partially mutate cache state.

## Resource projections use full versioned snapshots

Version one should avoid JSON Patch.

```ts
type ResourceUpdated = {
  type: 'resource.updated'
  ref: {
    type: 'todo'
    id: string
  }
  version: number
  value: Todo
}
```

Reconciliation is monotonic per scoped resource:

```ts
function applyResourceSnapshot(frame: ResourceUpdated) {
  const current = entities.get(scopedKey(frame.ref))

  if (current && frame.version <= current.version) {
    return
  }

  const value = TodoSchema.parse(frame.value)

  entities.set(scopedKey(frame.ref), {
    ref: frame.ref,
    version: frame.version,
    value,
  })
}
```

If the client has version 5 and receives the complete snapshot at version 8, it can safely replace version 5. Missing versions 6 and 7 do not matter for current entity state.

Versions must be monotonic for one resource identity within one scope. They need not be globally ordered or comparable across resources.

## Deletes need versioned tombstones

```ts
type ResourceDeleted = {
  type: 'resource.deleted'
  ref: ResourceRef
  version: number
}
```

The client records enough tombstone information to reject a delayed older update after deletion:

```text
todo:123 v8 deleted
late todo:123 v7 update
→ ignore
```

Tombstones need a retention policy. Removing them immediately permits stale delayed events to resurrect deleted entities.

Authorization revocation is not necessarily deletion. A distinct semantic event may be required:

```text
resource.evicted
resource.access_revoked
scope.invalidated
```

The server must not leak whether an inaccessible resource still exists.

## Collection store

Collections store references, not resource copies.

```ts
type CollectionEntry = {
  key: CollectionKey
  refs: ResourceRef[]
  status: 'idle' | 'loading' | 'ready' | 'error'
  freshness: 'fresh' | 'stale'
  generation: number
  snapshotCursor?: string
  error?: ClientError
}
```

```ts
collections = {
  'todos.list:{"status":"pending"}': {
    refs: [
      { type: 'todo', id: '1' },
      { type: 'todo', id: '2' },
    ],
    freshness: 'fresh',
    generation: 4,
  },
}
```

Selectors dereference these refs through the Entity Store. Updating one entity updates every view that references it without copying the resource into each collection.

## Collection keys require canonical input encoding

These inputs are semantically equivalent:

```ts
{ status: "pending", owner: "me" }
{ owner: "me", status: "pending" }
```

They must produce the same key. Collection key construction should:

- validate input through its schema;
- apply schema defaults;
- remove undefined fields according to a documented rule;
- encode keys in stable order; and
- include cache scope and collection version.

Do not use raw `JSON.stringify(input)` as a public identity contract.

## Collection membership should be intentionally unmagical

The initial rule should be:

> **Resource values reconcile automatically. Query membership does not.**

Praxem should not attempt to interpret arbitrary filters, sort order, pagination, permissions, or derived membership.

```text
resource.updated
→ update the normalized entity

resource.created/deleted
→ invalidate relevant collections

query-dependent field change
→ invalidate relevant collections
```

A plugin can safely declare broad dependencies:

```ts
defineCollection({
  id: 'todos.list',
  input: TodoFilterSchema,
  dependsOn: ['todo'],
})
```

Any Todo mutation may then invalidate the collection. Later, plugin-supplied invalidation logic can be more selective. The runtime must not guess domain query semantics.

## Collection invalidation needs generations

Simple `stale = true` is not sufficient because refetches and invalidations can race.

Example:

```text
collection generation 4 starts refetch
server invalidates generation 5
old generation 4 HTTP response arrives
```

The old response must not mark the collection fresh after the newer invalidation.

Conceptually:

```ts
const startedAtGeneration = collection.generation
const response = await fetchCollection()

if (collection.generation !== startedAtGeneration) {
  // Normalize safe entity snapshots, but do not mark membership fresh.
  scheduleAnotherRefetch()
  return
}

applyMembership(response.refs)
markFresh()
```

A snapshot cursor or server-issued collection revision is stronger than a purely local counter and should be used when available.

## HTTP and realtime must share one race-free handoff

The naïve sequence has a gap:

```text
HTTP snapshot at time A
mutation occurs at time B
WebSocket joins at time C
```

The client can miss the mutation at B.

Joining first also has a race unless buffered events are reconciled with the snapshot.

Every subscribable snapshot needs a cursor or revision boundary:

```ts
type ResourceSnapshot<T> = {
  value: T
  version: number
  cursor: string
}
```

Safe flow:

```text
HTTP GET snapshot + cursor 142
      ↓
join topic since cursor 142
      ↓
receive events 143+
```

If the cursor is too old, the server instructs the client to replace from a new snapshot. This handshake is a core correctness requirement, not an optimization.

## HTTP normalization

HTTP and WebSocket must not create separate state systems.

```ts
const response = await client.collections.fetch('todos.list', { status: 'pending' })
```

The runtime:

1. validates the response envelope;
2. validates each resource;
3. applies full snapshots monotonically to the Entity Store;
4. stores only refs in the Collection Store; and
5. records the snapshot cursor or revision.

Later WebSocket projections modify the same entity entries.

## Threads are ordered materialized views

A Thread is not an ordinary resource, but “committed snapshot plus transient live overlay” is also too vague. If streaming events are persisted for replay, they are already durable observations.

Use:

```text
durable Thread Snapshot
+
ordered durable Thread Events after snapshot cursor
+
local pending UI overlay
=
materialized Thread View
```

```ts
type ThreadState = {
  snapshot: ThreadSnapshot
  cursor: ThreadCursor
  pendingByCursor: Map<ThreadCursor, ThreadEvent>
  local: LocalThreadOverlay
  connection: 'offline' | 'joining' | 'live' | 'recovering'
}
```

The local overlay is for client-originated state not yet acknowledged, such as a pending user message. It should not be used to classify all server streaming events as nondurable.

## Parts and messages require stable identity

Thread reduction follows:

```text
threadId
  ↓
messageId
  ↓
partId
```

```ts
type ThreadEvent =
  MessageStarted | PartCreated | PartUpdated | PartCompleted | MessageCompleted | MessageFailed
```

An updating progress part retains one ID:

```ts
{
  type: "part.updated",
  partId: "progress_1",
  partType: "todos.progress",
  data: {
    progress: 0.5,
    message: "Comparing options",
  },
}
```

The part payload is validated using its plugin-defined schema before applying the event.

Whether text uses repeated `part.updated` snapshots or append-only `part.delta` events is a protocol decision. The reducer must make either representation deterministic and replay-safe.

## Thread events require duplicate, gap, and ordering handling

Receiving cursor 152 after cursor 149 does not permit blindly applying it if cursors 150 and 151 are required for reduction.

The Thread Store should:

- ignore already-applied cursors;
- buffer a bounded number of future events;
- request replay for detected gaps;
- replace from an HTTP snapshot when replay is unavailable; and
- reject conflicting events for the same cursor.

Cursor comparison and ordering are server-defined. The client should not assume Redis Stream IDs are ordinary integers or expose Redis-specific cursor semantics publicly.

## Reconnect is deterministic

```text
client has thread cursor 149
socket reconnects
client joins thread since 149
server sends 150, 151, 152
```

If the cursor has expired:

```text
server → replay.unavailable
client → HTTP thread snapshot
client → replace snapshot and cursor
client → rejoin from new cursor
```

The same principle should apply to resource topics where replay matters. Full resource snapshots make recovery easier because a newer snapshot supersedes missed intermediate values.

## Protocol frames should remain semantic

Avoid one generic CRUD protocol for every domain.

```ts
type ProtocolFrame =
  | ResourceCreated
  | ResourceUpdated
  | ResourceDeleted
  | ResourceAccessRevoked
  | CollectionInvalidated
  | MessageStarted
  | PartCreated
  | PartUpdated
  | PartCompleted
  | MessageCompleted
  | MessageFailed
  | TopicReady
  | ReplayUnavailable
  | ProtocolError
```

Resource snapshots, collection freshness, and thread assembly have different semantics. Keeping frames distinct allows each reducer to enforce the correct invariants.

## `ReadableStream` is an adapter detail

A WebSocket adapter may expose decoded frames as:

```ts
ReadableStream<ProtocolFrame>
```

That can be convenient, but it is not the client architecture. A `ReadableStream` is normally single-consumer and does not itself provide multicast subscriptions, replay, state, backpressure policy, or reconnection.

The transport adapter should decode and validate frames, then feed one internal dispatcher:

```text
bytes
  ↓
bounded frame decoder
  ↓
schema validation
  ↓
internal dispatcher
  ├─ resource reducer
  ├─ collection reducer
  ├─ thread reducer
  └─ transport diagnostics
```

Malformed or oversized frames must fail safely without corrupting stores.

## Backpressure and slow consumers

Thread text deltas can arrive faster than React should render. The client needs policies for:

- bounded transport buffers;
- batching notifications;
- coalescing replaceable progress events;
- preserving nonreplaceable semantic events;
- maximum frame and part sizes; and
- recovery after overflow.

React notification batching may occur at animation-frame or microtask boundaries without changing durable cursor application order.

## Subscription management

One socket should multiplex logical topics. The client must reference-count subscriptions:

```text
Component A watches todo:123
Component B watches todo:123
→ one topic.join

Component A unmounts
→ remain joined

Component B unmounts
→ topic.leave
```

Subscription state needs:

- desired topics;
- acknowledged topics;
- last cursor by topic;
- join generation;
- reference count;
- authorization/error state; and
- reconnect rejoin behavior.

Hooks must not send socket frames directly.

## Optimistic state is an overlay

> **Server snapshots and projections are canonical. Client mutations remain overlays until acknowledged.**

```text
base
  canonical versioned resource

overlay
  one or more pending local operations

view
  deterministic merge presented to UI
```

Example:

```text
base:    todo:123.status = pending, v7
overlay: operation op9 proposes completed
view:    completed
```

On server acknowledgement with version 8:

```text
base = completed, v8
remove overlay op9
```

On rejection:

```text
remove overlay op9
view returns to pending
surface operation error
```

Overlays should be associated with operation IDs and base versions so concurrent optimistic operations can be rebased or rejected deterministically.

## Temporary IDs require explicit reconciliation

Creating `todo:temp_1` and later renaming it to `todo:123` affects:

- entity keys;
- collection refs;
- component subscriptions;
- optimistic relationships;
- thread resource refs; and
- pending operations.

Do not treat this as a simple map rename. Prefer a client-generated request/entity correlation ID accepted by the server, or defer optimistic entity creation in version one.

The Todo spike can skip general optimistic creation. Realtime and immediate HTTP acknowledgements already provide low latency.

## Optimism should be opt-in and domain-supplied

Praxem should not infer optimistic results for arbitrary Actions. A future plugin may supply a typed reducer:

```ts
completeTodo.optimistic = (view, input) => {
  // Domain-owned prediction.
}
```

The initial client should expose overlay primitives but avoid automatic optimistic mutation magic.

## Direct Actions and thread commands converge through projections

```ts
await client.actions.todos.create({
  title: 'Buy milk',
})

await thread.send({
  command: {
    action: 'todos.execute',
    input,
  },
})
```

Both eventually produce committed resource projections.

A direct Action response may contain authoritative resource envelopes and versions. The client can normalize these immediately as a write-through optimization. The later WebSocket projection is ignored as a duplicate.

Do not normalize arbitrary Action output by searching for resource-shaped objects. Only explicitly typed resource envelopes or declared output locations are safe.

## Response and projection races

```text
HTTP response contains todo:123 v8
WebSocket projection contains todo:123 v8
```

Whichever arrives first applies. The duplicate is ignored.

If a response contains version 8 after the socket has already applied version 9, monotonic reconciliation ignores version 8. This works only if both transports carry authoritative versions from the same server commit.

## Server transactions remain server-only

The client receives only committed projections. It does not model server transaction begin, rollback, or store internals.

```text
Action
  ↓
server unit of work
  ↓
commit
  ↓
durable projection intent
  ↓
client projection
```

Optimistic client overlays are not distributed database transactions and should use different terminology.

## Store tracking boundary on the server

Automatic client projection depends on server writes passing through an observable resource boundary.

```ts
await ctx.resources.todo.update(id, patch)
```

is observable. Arbitrary raw writes such as:

```ts
await rawPrisma.todo.update(...);
```

are not automatically visible to Praxem.

The initial spike should use Praxem-aware resource repositories or store adapters that produce explicit pending resource changes. Do not claim arbitrary database mutation discovery.

## SSR and hydration require scope and cursor integrity

TanStack Start can return typed snapshots from a route loader:

```ts
return {
  resources: [todoEnvelope],
  threads: [threadSnapshot],
}
```

The browser hydrates them:

```ts
client.hydrate(loaderData)
```

Hydration must verify:

- the authenticated cache scope matches;
- schemas and app versions are compatible;
- server snapshots carry versions and cursors;
- duplicate hydration is monotonic;
- no protected state is shared across SSR requests; and
- realtime joins resume after the hydrated cursors.

The client must never reuse a server-side singleton cache across users.

## Cache retention and garbage collection

Normalized caches otherwise grow without bound. The client needs a conservative retention policy:

- active resource subscriptions pin entities;
- collection refs pin their referenced entities;
- active thread views pin their snapshots and parts;
- optimistic operations pin affected state;
- unreferenced entries become eligible for timed eviction; and
- version tombstones remain long enough to reject delayed stale frames.

Eviction removes a local projection, not canonical server state. The next selector access may trigger an HTTP read.

## Framework-neutral core and React selectors

Conceptual modules:

```text
@praxem/client-core
  schemas and protocol consumption
  entity, collection, thread, and operation stores
  reconciliation, hydration, subscriptions, GC

@praxem/client-ws
  WebSocket transport
  decode, reconnect, join/leave, cursor replay

@praxem/react
  Provider
  useResource
  useCollection
  useThread
  useOperation
```

These do not necessarily need to be separate published packages initially.

React hooks should be selectors over the runtime:

```ts
const todo = useResource('todo', todoId)
```

implemented through a stable external-store subscription such as `useSyncExternalStore`. Snapshot objects should retain referential stability when selected data has not changed to prevent unnecessary renders.

## Corrected Todo client flow

### 1. Initial collection read

```text
HTTP GET todos.list
→ validate resource envelopes
→ normalize Todo snapshots
→ store collection refs and snapshot cursor
```

### 2. Subscribe without a race

```text
join collection topic since snapshot cursor
```

### 3. Open one Todo and its Thread

```text
HTTP Todo snapshot + cursor
HTTP Thread snapshot + cursor
join resource and thread topics from those cursors
```

### 4. Request execution

The client sends a typed thread command. Local operation state may show that submission is pending.

### 5. Observe background work

Thread events show:

```text
todos.execute — queued
todos.execute — running
Starting task — 10%
Comparing options — 70%
```

The canonical Todo resource remains at its previous committed state during the single Action invocation. The client must not invent `Todo.status = "running"` from thread progress.

### 6. Apply the committed result

Praxem atomically commits the completed Todo, thread result, and projection intent. The client independently receives:

```text
thread action completed
thread result part
resource.updated todo:2 v5 full snapshot
collection.invalidated todos.list generation N
```

Entity and Thread Stores reconcile through their own semantics. The collection is refetched over HTTP.

### 7. Recover after disconnection

The client rejoins each desired topic from its last cursor. It replays missing thread events or replaces from a snapshot if replay is unavailable. A full resource snapshot safely supersedes missed older snapshots.

## Automatic behavior ceiling

Praxem should automatically handle:

- scoped resource identity;
- schema validation;
- full resource create/update/delete projections;
- monotonic versions and tombstones;
- normalized dereferencing;
- declared collection invalidation;
- ordered thread reduction;
- duplicate suppression and replay;
- hydration and cursor handoff;
- subscription reference counting; and
- optional local overlays with explicit operation identity.

Praxem should not infer:

- arbitrary query membership;
- filtered ordering or pagination effects;
- derived aggregations;
- cross-resource business meaning;
- optimistic results for arbitrary Actions;
- whether thread progress implies canonical resource state; or
- authorization from cached possession of a resource.

The runtime's safe automatic boundary is identity, declared dependencies, versions, and semantic events—not business inference.

## Client guarantees

### 1. Scoped identity

For a given cache scope and `ResourceRef(type, id)`, there is one canonical client entity entry.

### 2. Monotonic resources

An older resource version cannot overwrite a newer version or tombstone.

### 3. Ordered threads

Thread events are reduced in server-defined cursor order with duplicate and gap handling.

### 4. Recoverability

Confirmed realtime state can be reconstructed from a canonical snapshot plus events after its cursor.

### 5. Explicit local state

Optimistic and pending UI state is represented as an overlay, never silently promoted to canonical state.

### 6. Scope isolation

State from one tenant or authenticated subject cannot leak into another scope through hydration, cache reuse, or reconnect.

### 7. Bounded automation

The runtime does not guess collection membership or business semantics it has not been given.

## Failure cases the spike must test

- HTTP snapshot followed by a mutation before topic join.
- Topic event arriving before HTTP snapshot application.
- Projection and HTTP response arriving in either order.
- Duplicate and stale resource snapshots.
- Resource deletion followed by a late stale update.
- Collection invalidation during an in-flight refetch.
- Thread event duplication, gaps, and out-of-order delivery.
- Replay cursor expiry and snapshot replacement.
- Socket reconnection with multiple reference-counted consumers.
- Invalid schema payload without partial cache mutation.
- Login, logout, and tenant switch with existing cached data.
- Hydration under the wrong cache scope.
- Optimistic operation rejection and overlapping overlays.
- Slow rendering under a high-rate text stream.
- Cache eviction followed by resubscription and reconstruction.

## Scope for the first Todo spike

Implement:

- one scoped Entity Store;
- one Collection Store with refs, stale state, and generations;
- one ordered Thread reducer;
- HTTP snapshot envelopes carrying versions and cursors;
- full resource snapshots and versioned tombstones;
- semantic protocol frames;
- one multiplexed WebSocket with reference-counted topics;
- reconnect and replay-unavailable recovery;
- hydration from TanStack Start;
- framework-neutral subscriptions; and
- thin React hooks.

Defer:

- general optimistic creation and temporary ID remapping;
- automatic collection membership maintenance;
- patches and delta-based resource state;
- offline mutation queues;
- persistent browser cache;
- cross-tab coordination;
- complex cache policies;
- derived queries and aggregations; and
- multiple published client subpackages unless implementation pressure proves useful boundaries.

## Final position

> **The server owns truth. The client owns scoped, recoverable projections. HTTP establishes a race-free snapshot boundary; realtime events advance it; explicit local overlays provide immediacy without impersonating canonical state.**

The thin slice should make `resource.updated`, `resource.deleted`, `collection.invalidated`, and `thread.*` concrete and then attack every race boundary. If the model remains understandable under duplicate delivery, reconnect, refetch, hydration, logout, and worker-driven progress, the client architecture has earned expansion.
