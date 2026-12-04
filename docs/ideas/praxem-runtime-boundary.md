# Praxem's Runtime Boundary

Status: **architectural guardrail, not an implementation specification.**

> Praxem owns one domain invocation through a committed outcome. It does not own
> durable continuation between invocations.

This note records the boundary that should govern Praxem as its runtime grows. It
is based on primary documentation for systems that solved adjacent problems,
but it is not a feature comparison. Each comparison answers two questions:

1. What did that system learn that Praxem should keep?
2. Which responsibility should Praxem deliberately leave outside core?

The danger is not that Praxem lacks precedents. The danger is that every useful
idea in those precedents begins to look like another Praxem primitive.

## The boundary in one picture

```text
host request / worker delivery / workflow activity
                        │
                        ▼
                 Praxem invocation
        identity · principal · middleware · action
        fencing · outcome · projection intent
                        │
                        ▼
              committed result or failure

ctx.invoke(action)              ctx.schedule(action)
execute and await now           create a future invocation

workflow engine / runner
coordinates time, waits, signals, and sequences between invocations
```

An Action must end. It may invoke another Action immediately or schedule a
future invocation, but it does not become a suspended workflow. A continuation
is represented by another invocation coordinated outside the Action.

That rule leaves Praxem with a narrow but strong responsibility:

```text
prepare → transport identity → claim attempt → execute Action →
accept one outcome → record projection intent → publish
```

## What the research contributes

### Restate: make the invocation real, but choose where durability ends

Restate is the closest comparison. Its runtime is log-first: the replicated log
is the ground truth, materialized state is rebuildable, and a handler can replay
its journal after failure. Durable operations such as `ctx.run`, waits, and
timers make continuation part of handler execution.

Praxem should keep:

- invocation identity as a first-class runtime concept;
- a journal whose authority is explicit rather than implied;
- fenced attempts so an old execution cannot publish after ownership changes;
- materialized projections that can be reconstructed from durable truth.

Praxem should not copy durable continuation into Actions. APIs such as
`ctx.step()`, `ctx.sleep()`, `ctx.waitForSignal()`, or durable promises would
move the workflow boundary inside domain execution. Praxem's deliberate fork is:

> A Restate handler may resume. A Praxem Action returns; continuation invokes an
> Action again.

This makes the execution journal a serious architectural commitment. If it is
authoritative, recovery and projection must follow it. If another store is the
authority, the journal must not be described as the source of truth.

### Orleans and Service Fabric Actors: abstractions have an applicability shape

Actor runtimes remove difficult mechanics around identity, activation,
placement, state, and concurrency. Their own guidance still has to explain when
actors fit and warn about call graphs, blocking work, and inappropriate state
boundaries.

Praxem should keep runtime-managed lifecycle and concurrency where a declared
primitive earns them. It should reject the inference that every Resource needs
a Thread, every operation is a workflow, or every domain object needs runtime
identity.

Stronger semantics must remain opt-in. An ordinary Action and Resource should
stay ordinary.

### Seneca: hide plumbing, not semantic boundaries

Seneca's action patterns decouple callers from implementation location and
transport. That validates named Actions and plugin boundaries as useful units of
composition.

Location transparency becomes harmful when a local-looking call might silently
acquire queueing, serialization, latency, or retry semantics. Praxem should keep
the distinction visible:

```ts
await ctx.invoke(action, input) // execute now and await the result
await ctx.schedule(action, input) // create deferred execution
```

Both routes target the same Action. They are not the same operation.

### Dapr: coexist with the host without becoming an infrastructure catalog

Dapr proves the value of supplying distributed-system capabilities beside an
existing application framework. That supports Praxem's goal of working inside
TanStack Start, Next, Express, or a plain Node process instead of taking over
their HTTP loops.

Its broad building-block vocabulary is also a warning. Praxem does not need core
APIs for databases, search, documents, mail, object storage, collaboration, and
every future integration. A lifecycle-managed application capability can carry
those values without teaching core their meaning.

Consequently, a service or capability `kind` is diagnostic metadata. Behavior
must come from a structural interface, not a magic string.

### Inngest and Trigger.dev: observe attempts without importing a step DSL

Checkpointed steps give durable workflow systems excellent retries, waits, and
observability. They also require application authors to choose step boundaries,
stable identifiers, retry safety, and side-effect placement.

Praxem already has a named, typed, authorized unit of domain work: the Action. It
should use the Action as its attempt and observability boundary instead of
adding `ctx.step()` inside it. Human approval, long waits, and multi-stage
sequences belong to a workflow runner that invokes Actions.

Praxem should still learn from their operational experience: attempts, retry
reasons, idempotency keys, dispatch state, and final outcomes need excellent
diagnostics.

### Encore and Nitric: let composition read like architecture, without magic

Encore and Nitric show why developers value declarations that reveal services
and infrastructure relationships. Praxem's composition root should answer what
the application owns and opens:

```ts
defineApp({
  plugins: [blog, editorial],
  services: { db, collaboration },
  runners: { background, durable },
})
```

Praxem should keep that graph explicit. It should not infer a deployment topology,
provision infrastructure, or reduce provider-specific facilities to generic
lowest-common-denominator APIs.

## The lessons in one table

| System                    | What its runtime owns                               | Lesson Praxem keeps                             | Boundary Praxem protects                       |
| ------------------------- | --------------------------------------------------- | ----------------------------------------------- | ---------------------------------------------- |
| Restate                   | durable handlers, journal, state, waits             | authoritative invocation identity and fencing   | no durable continuation inside an Action       |
| Orleans / Reliable Actors | identity, activation, placement, state, concurrency | runtime-owned mechanics for opted-in primitives | no everything-is-an-actor model                |
| Seneca                    | action dispatch and transport                       | Actions and plugins as decoupling units         | `invoke` and `schedule` remain distinct        |
| Dapr                      | distributed building blocks beside the app          | host coexistence and narrow capability seams    | no infrastructure encyclopedia in core         |
| Inngest / Trigger.dev     | durable tasks, steps, retries, waits                | attempt visibility and operational clarity      | no step DSL inside domain work                 |
| Encore / Nitric           | declared application and infrastructure graph       | readable composition roots                      | no implicit topology or provisioning ownership |

## Praxem's negative space

The framework becomes clearer when ownership is explicit:

| Concern                                                          | Owner                  |
| ---------------------------------------------------------------- | ---------------------- |
| one domain invocation and its accepted outcome                   | Praxem                 |
| Action authorization, middleware, context, and projection intent | Praxem                 |
| database isolation and query correctness                         | store / data adapter   |
| durable waits, signals, compensation, and multi-step sequencing  | workflow engine        |
| carrying a prepared invocation to another process                | runner                 |
| HTTP loop, process signals, and framework shutdown integration   | host adapter           |
| database pools and other long-lived dependencies                 | application capability |
| CRDT or collaboration semantics                                  | application service    |
| inference, model routing, and agent implementation               | application facility   |
| deployment topology and infrastructure provisioning              | application / platform |

Praxem may integrate with every row. It should not absorb every row.

## Enforceable design invariants

These are review rules, not aspirations.

### 1. An Action always terminates

> Settled, and on narrower grounds than this note argues from. Approval is an AI
> concern, not an invocation concern: it is a property of giving a model the
> ability to act, and belongs wherever Actions are exposed to a model as tools.
> `paused` is withdrawn from `praxem-execution-journal.md` as a result. The
> lifecycle stays narrow so a developer composes the wait they actually want
> rather than inheriting one.

An Action returns a result or throws. It never stores a durable continuation,
waits for a future signal through Praxem, or resumes from an internal step.

### 2. A Runner transports Actions; it does not redefine them

A Runner can enqueue prepared invocation data, deliver it, and close its
consumer. Its ability is structural. `kind: 'runner'` must not be what grants
behavior.

Vendor workflow concepts stay behind adapters. A Temporal workflow may compose
Praxem Actions, but Praxem Actions do not become Temporal workflows.

### 3. `invoke` and `schedule` remain visibly different

They can share validation, principal propagation, and execution machinery. They
must not hide their different timing, failure, and delivery semantics behind a
single location-transparent call.

### 4. The journal is authoritative or it is not the boundary

If Praxem claims an invocation outcome committed, the durable authority must be
able to reconstruct that claim and its unpublished projection intent after a
crash. A best-effort log written beside an independently committed result is
observability, not an execution journal.

The implementation must choose and name its consistency model. Valid designs
include a shared transaction, an authoritative Praxem journal followed by
materialization, or an outbox with explicit reconciliation. The documentation
must not promise stronger atomicity than the chosen model supplies.

### 5. Lifecycle capability is narrow

A long-lived dependency may be started, used, and stopped by the runtime. That
does not make it a dependency-injection container or put it on every Action
context. Dependencies remain explicitly composed where they are used.

`kind` describes a capability for diagnostics. Interfaces describe what it can
do.

### 6. Hosts own host integration

Core should expose lifecycle operations with clear idempotency and ordering.
TanStack, Node, Vite, or another adapter should translate its host's startup,
shutdown, and signal conventions into those operations. Core should not inspect
global process state to pretend every host has the same lifecycle.

Good developer experience still matters: an adapter may make the correct path a
one-line entry point. The abstraction boundary and the amount of boilerplate
are separate questions.

### 7. Strong semantics are opt-in

Not every invocation needs a durable journal, a lease, or a remote runner. The
execution class must be explicit enough that a local request does not silently
pay for or imply workflow-grade durability.

## Implications for the current API

### `Service` may be too broad a name

Across several compared systems, “service” means a domain or network boundary.
Praxem currently uses it for an application-owned long-lived value. The behavior
is coherent; the name may not be.

Names to pressure-test at real call sites include `Capability`,
`ManagedResource`, and `LifecycleResource`. The winner should make these lines
self-explanatory without turning Action context into a service locator:

```ts
const db = defineCapability({ start, stop })

defineApp({
  capabilities: { db },
})
```

This is an open naming decision, not a reason to expand the abstraction.

### Runner behavior must be structural

BullMQ naturally implements deferred Action transport. Temporal can implement
that transport at an activity boundary while keeping workflow state and waits
in Temporal. A runner contract should say exactly what all implementations can
honestly provide; it should not flatten every workflow engine into a generic
queue.

If the common contract cannot describe both cleanly, Praxem should use separate
adapters rather than weaken the semantics.

### Host mounting belongs at the adapter boundary

The desired TanStack experience can remain concise:

```ts
export default withPraxem(praxem, createServerEntry({ fetch: handler.fetch }))
```

But the TanStack adapter—not generic core—should know when that host has opened,
how its development server disposes resources, and how production termination
is handled. A dedicated worker remains an explicit process entry because a
separate process must have an executable entry point.

### The journal needs a crash model before another API

Before adding journal methods, test the state transitions around:

- crash before the Action begins;
- crash after a side effect but before outcome acceptance;
- lease expiry while an old attempt still runs;
- crash after accepted outcome but before projection publication;
- replay after a deploy or schema change.

The API should follow the durable truth model, not lead it.

## Pressure test for every proposal

Before adding a runtime primitive, answer:

1. Does this strengthen one invocation, or continue work after it should return?
2. Could an external workflow engine compose existing Actions instead?
3. Is the capability general, or is core learning one vendor's vocabulary?
4. Does the call site preserve timing, failure, and serialization boundaries?
5. Which record is authoritative after a crash?
6. Can an ordinary Action avoid the stronger cost and semantics?
7. Is this application behavior, deployment behavior, or host integration?
8. Can the composition root explain the ownership without discovery magic?
9. Does an interface express the behavior, or does a string `kind` trigger it?
10. What concrete application becomes impossible if Praxem does not own this?

If the last answer is only “the framework could make it convenient,” the feature
probably belongs in an adapter or application library.

## Do not add without new evidence

- `ctx.step()`, `ctx.sleep()`, `ctx.waitForSignal()`, or durable promises;
- workflow state or human-wait state inside an Action;
- an implicit `ctx.services.get(...)` container;
- behavior selected by `ServiceKind` strings;
- automatic infrastructure discovery or provisioning;
- a rule that every Action, Resource, or Thread gets the strongest runtime
  semantics;
- host-specific signal handling in generic runtime core.

These are not permanent bans. They are requests for evidence strong enough to
move the boundary deliberately.

## Decisions and open questions

Decide now:

- Actions end; durable continuation stays outside them.
- Runners transport prepared invocations and are structurally typed.
- `kind` is diagnostic only.
- host adapters own host lifecycle integration.
- stronger execution semantics are opt-in.
- an execution journal must have a named durable authority.

Keep open until call sites and failure tests decide them:

- whether `Service` should be renamed;
- which invocations require durable journaling;
- whether the journal or an application outbox is authoritative;
- the exact Temporal adapter boundary;
- the package and API shape of host adapters.

## Falsification work

The next useful work is not another abstraction. It is proving this boundary
against difficult cases:

1. A Temporal workflow invokes three Actions, waits for approval, and resumes
   without introducing continuation APIs into Praxem.
2. A BullMQ runner transports the same prepared invocation and preserves
   principal, fencing, idempotency, and projection behavior.
3. A TanStack adapter provides one-line lifecycle integration in development and
   production without core inspecting `process`.
4. Crash tests establish one authoritative outcome and recover unpublished
   projection intent.
5. A Postgres reference app makes the long-lived dependency API read clearly
   without exposing a global service bag.

If those proofs require violating an invariant above, revise the boundary with
the evidence in hand.

## Relationship to the other design notes

- [Praxem thesis](./praxem-thesis.md) defines the product and plugin compression
  boundary.
- [The execution journal](./praxem-execution-journal.md) explores attempts, epochs,
  and the durability promise.
- [Invocation lifecycle](./praxem-invocation-lifecycle.md) covers commit,
  projection, retries, and convergence.
- [Invocation reconstruction](./praxem-invocation-reconstruction.md) defines the
  transport-safe Action boundary.
- [Runners and background execution](./praxem-runners-and-background-execution.md)
  explores execution classes and runner portability.
- [Services and process roles](./praxem-services-and-roles.md) covers managed
  dependencies and one-process-to-split-process evolution.
- [The API, as decided](./praxem-api-shape.md) records the current proposed and
  implemented surface; this note is the test future API changes must pass.

## Primary research

These sources support the descriptions above. The Praxem decisions are our
architectural conclusions, not claims made by those projects.

- [Restate architecture](https://docs.restate.dev/references/architecture) —
  log-first execution, journal recovery, epochs, and materialized state.
- [Restate handlers](https://docs.restate.dev/foundations/handlers) — durable
  handlers, context operations, services, virtual objects, and workflows.
- [Microsoft Orleans overview](https://learn.microsoft.com/en-us/dotnet/orleans/overview) —
  virtual actors and runtime-managed distributed application behavior.
- [Service Fabric Reliable Actors](https://learn.microsoft.com/en-us/azure/service-fabric/service-fabric-reliable-actors-introduction) —
  the fit and constraints of actor-shaped application units.
- [Service Fabric actor platform](https://learn.microsoft.com/en-us/azure/service-fabric/service-fabric-reliable-actors-platform) —
  activation, lifecycle, concurrency, and state management.
- [Seneca action patterns](https://senecajs.org/docs/tutorials/understanding-prior-actions.html) —
  message-oriented action composition and dispatch.
- [Dapr building blocks](https://docs.dapr.io/developing-applications/building-blocks/) —
  host-adjacent distributed capabilities and their breadth.
- [Inngest function execution](https://www.inngest.com/docs/learn/how-functions-are-executed) and
  [Inngest steps](https://www.inngest.com/docs/learn/inngest-steps) — checkpointed
  execution, retries, and durable step boundaries.
- [Trigger.dev execution model](https://trigger.dev/docs/how-it-works) — durable
  tasks and long-running execution.
- [Understanding Encore](https://encore.dev/docs/understanding-encore) — deriving
  an application and infrastructure model from code.
- [Nitric documentation](https://nitric.io/docs) — application-declared cloud
  resources mapped to providers.
