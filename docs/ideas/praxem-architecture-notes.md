# Praxem Architecture Notes

This note complements `praxem-ai-runtime-positioning.docx` and the original Todo spike brief. It records the architectural concerns, validation questions, and recommended scope that should accompany Praxem's positioning thesis.

## Strategic thesis

> **AI SDKs solve inference. Praxem solves the application around it.**

Praxem should provide the durable application primitives around AI—actions, resources, threads, typed parts, streaming, realtime state, permissions, and typed clients—while allowing applications to bring any inference stack.

The corresponding design invariant is:

> **Inference is pluggable. Application semantics are not.**

This is a strong and durable position. The architecture has a coherent center: ordinary domain work should be safely operable by humans, software, workflows, and AI without turning the domain layer into an agent framework.

The strongest decisions in the current direction are:

- Actions remain independent of transport, framework, and inference provider.
- Threads represent durable, user-visible work; invocation identifiers remain internal operational details.
- Resource state and thread activity are separate projections.
- HTTP supplies canonical reads while WebSocket supplies liveness.
- Resource changes are projected only after successful mutation.
- The Todo application is an experiment for discovering abstractions, not merely a demonstration of a predetermined architecture.

## Principal concern: total scope

The proposal combines several independently difficult systems:

- a plugin and capability system;
- deeply inferred TypeScript APIs;
- transactional mutation tracking;
- durable thread and typed-part models;
- a streaming and replay protocol;
- Redis persistence and realtime distribution;
- a normalized client cache;
- framework and WebSocket adapters; and
- eventual React integration.

Any one of these can grow into a project. The spike should test the seams between them rather than trying to complete every subsystem. A small vertical slice that exposes architectural friction is more valuable than broad but shallow implementation coverage.

## 1. Mutation tracking is the hardest hidden problem

The goal that plugin authors write ordinary store code while the runtime automatically derives a resource change set is attractive, but difficult if Praxem does not control the store boundary. Reliably intercepting arbitrary repository or database code is likely to become magical, incomplete, or coupled to specific persistence technologies.

For the spike, prefer explicit runtime-aware resource mutations:

```ts
const todo = await ctx.resources.todo.update(id, patch)
```

The runtime can record this operation deterministically. Support for arbitrary plugin stores should wait until the spike reveals a clean contract.

Questions to answer:

- Does Praxem own a resource repository contract?
- Can a plugin return explicit mutation results without excessive ceremony?
- Is there a useful wrapper around user-supplied stores that remains honest about what it can observe?

## 2. Commit and publication require recoverable semantics

“Publish after the action succeeds” prevents premature state projection, but it does not solve the case where persistence commits and projection publication fails. In that case, canonical state changes while subscribed clients receive nothing.

The system needs an outbox-like boundary or another recoverable publication record. If Redis is both persistence and realtime infrastructure for the spike, an entity mutation and projection-event append could be committed atomically with a Redis transaction or Lua script. Distribution can then resume from the durable event.

The important invariant is stronger than “publish after success”:

> A committed resource change must have a durable projection event that can eventually be delivered.

## 3. Context typing can become more complex than the runtime

Precisely inferred action capabilities are valuable, but elaborate generic composition can cause slow TypeScript compilation, unreadable errors, and framework-internal casts in trivial plugin code.

Start with a small capability vocabulary and structural intersections:

```ts
type ExecuteContext = StoreContext & ThreadContext & ApplicationInferenceContext
```

The application—not Praxem core—should decide whether the last capability is named `ai`, `model`, `agent`, `inference`, or something domain-specific.

Validate developer experience before building a generalized provider-composition system:

- Does a missing capability produce a short, local compiler error?
- Can an action signature be understood without inspecting framework internals?
- Does app-level inference remain fast enough in a realistic plugin graph?

## 4. Threads need an explicit event model

The materialized thread shown to the UI can appear mutable, but its durable history should be replayable and diagnosable. A useful starting point is an append-only event log with stable identifiers and upsert-like materialization:

```text
part.started
part.delta
part.completed
part.failed
```

This supports streamed text, progress, and evolving structured results without sacrificing replay. The design still needs explicit answers for:

- whether parts may be replaced after completion;
- how concurrent or nested actions identify their parts;
- whether deltas are persisted individually or compacted;
- how duplicate events are detected; and
- how the client reconstructs a thread after reconnect.

Praxem should stream useful domain artifacts, not hidden model reasoning.

## 5. Topic and replay guarantees must be specified first

Before the WebSocket protocol becomes concrete, define its observable guarantees:

- **Ordering scope:** likely per topic or stream, not global.
- **Delivery:** likely at least once.
- **Deduplication:** a stable event ID and/or topic cursor.
- **Replay retention:** how long missed events remain available.
- **Initial synchronization:** snapshot plus a cursor with a defined race-free boundary.
- **Expired cursors:** a clear reset or refetch response.
- **Reconnect behavior:** deterministic handling of duplicates and gaps.

If these are left implicit, reconnect testing will force accidental protocol redesigns later.

## 6. Normalized resources and collections have asymmetric difficulty

Replacing one canonical entity after `resource.updated` is straightforward. Maintaining filtered, sorted, paginated, or permission-sensitive collection membership is not.

The proposed version-one policy is correct:

- apply resource snapshots directly to the normalized entity cache;
- invalidate affected collections after create, delete, or uncertain membership changes; and
- refetch those collections over HTTP.

Avoid introducing Apollo-like cache policy machinery during the spike.

## 7. Authorization must cover every access path

A principal or organization check at action invocation is insufficient. Authorization also applies to:

- HTTP resource and collection reads;
- topic joins;
- resource projections;
- thread access and replay;
- cancellation;
- nested action invocation; and
- any retained approval or interaction part.

A correctly authorized action does not prevent a client from subscribing to another tenant's resource topic. Topic names are routing identifiers, not authorization tokens.

Authorization should therefore be checked when access is established and, where necessary, when durable events are replayed.

## 8. Keep inference adapters outside core

Optional packages can make popular libraries pleasant:

```text
@praxem/vercel-ai
@praxem/tanstack-ai
@praxem/mastra
```

They should translate external streams and results into Praxem parts without shaping Praxem's core contracts. At the lowest level, Praxem should accept ordinary values and async iterables.

The complete Todo runtime must remain testable with a fake function:

```ts
async function fakeAI(prompt: string) {
  return 'done'
}
```

If replacing one inference library changes thread persistence, resource projection, client reconciliation, or plugin semantics, the boundary is leaking.

## Recommended initial package boundary

Begin with only the packages whose interfaces must be proven independently:

```text
@praxem/core      actions, resources, contexts, threads
@praxem/protocol  frames, events, codecs, errors
@praxem/client    cache, topics, thread projection
```

Keep the Node WebSocket adapter near the Todo demo until its portable interface becomes evident. Defer React bindings in favor of a small framework-neutral subscription API.

This is not a permanent package plan. It is a way to avoid freezing speculative seams too early.

## Recommended falsification spike

The most valuable experiment is narrower than the full implementation roadmap:

1. Load Todos over HTTP and normalize them in the client.
2. Join one resource topic and one thread topic over a single WebSocket.
3. Send a typed `todos.execute` command into the thread.
4. Run the action using an application-supplied fake or real inference facility.
5. Persist a progress sequence and final typed result to the thread stream.
6. Commit a Todo mutation together with a durable projection event.
7. Deliver the resulting resource snapshot to subscribers.
8. Disconnect one client during execution.
9. Reconnect with a cursor and reconstruct the same final thread without gaps or duplicate parts.
10. Confirm that a second client sees the Todo resource update without receiving private thread events.

The spike succeeds only if the Todo plugin remains small and understandable throughout.

## Evidence to collect

Treat implementation friction as architecture evidence. Record:

- every cast required in ordinary plugin code;
- every place a plugin learns about Redis, WebSocket, HTTP, or a host framework;
- every mutation the runtime cannot observe safely;
- every ambiguous reconnect or ordering case;
- every authorization decision without an obvious enforcement point;
- TypeScript compiler performance and error quality; and
- the amount of application-specific cache reconciliation code.

Do not preserve an invariant merely because it appears in the architecture document. When a simpler implementation conflicts with one, document the conflict and decide from evidence.

## Overall assessment

The positioning is excellent, and most of the proposed boundaries point in the right direction. Praxem can occupy a valuable layer precisely because it does not compete with inference libraries.

The project's success depends on making four semantics rigorous:

1. commit and projection consistency;
2. replay, ordering, and deduplication;
3. authorization across every access path; and
4. capability typing that remains pleasant for plugin authors.

If the narrow Todo experiment proves those properties while keeping plugin code boring, Praxem has earned a broader runtime and adapter ecosystem.
