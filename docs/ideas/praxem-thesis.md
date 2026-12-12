# Praxem — Plugin-First, AI-Native Application Runtime

> **Write the domain. Praxem handles the coordination.**

Praxem is a plugin architecture for applications where the developer writes domain logic and the runtime handles the repeated coordination around it: typed client/server contracts, resource identity, realtime synchronization, normalized caching, background execution, threads, streaming, auth context propagation, retries, recovery, and projection of committed state to clients.

Praxem is not an AI model framework. It does not own inference, prompts, agents, model routing, auth providers, databases, or web frameworks. Developers bring the tools they prefer; Praxem connects them.

This is the umbrella note. The sibling documents go deeper on each area and are linked from the sections below.

## Origin

The idea did not start as "build an AI framework". It started with integrations.

```text
Integration A   same scaffolding + provider-specific logic
Integration B   same scaffolding + provider-specific logic
Integration C   same scaffolding + provider-specific logic
```

The scaffolding repeated every time: connection handling, actions, permissions, execution context, error handling, streaming, client updates, background execution, retries, resource identity, integration-specific state. Only a small part of each integration was genuinely unique.

> Why am I rebuilding the same application scaffolding for every integration?

The plugin emerged as the way to isolate the unique part from the repeated part. Then the question widened: if a plugin can encapsulate an external integration, can the same abstraction describe an entire application domain?

```text
integration plugin → domain plugin → typed actions/resources →
client/server inference → realtime projection → threads →
background runners → Praxem
```

## Plugin-first

A Praxem application is composed of plugins. A plugin answers five questions — see [plugin anatomy](./praxem-plugin-anatomy.md) for the teaching order.

| Question                  | Declaration                                           | What the runtime derives                                                                                                                                         |
| ------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What does it own?         | `resources`                                           | identity, schema validation, cache identity, default resource projection, subscriptions, serialization, versioning                                               |
| What can it do?           | `actions`                                             | typed invocation, validation, execution lifecycle, commit handling, runner compatibility, error boundaries, change tracking, projection after commit             |
| What can it show?         | `parts`                                               | thread streaming, typed wire payloads, client inference, renderer typing, runtime validation                                                                     |
| What can clients observe? | usually nothing — `resource/{type}/{id}` is automatic | live projection scopes                                                                                                                                           |
| What does execution need? | `context`                                             | store, principal, thread, inference, connection, logger, signal — composed, never a service bag (`ctx.services` is declared and typed per plugin; see internals) |

### The plugin is the compression boundary

Internally Praxem carries real weight: transaction boundaries, projection retries, WebSocket multiplexing, cache reconciliation, thread cursors, worker leases, resource versions, reconnect logic, schema validation. Plugin authors should need almost none of it.

```text
unique domain logic
        │
        ▼
      Plugin
        │
        ▼
repeated application infrastructure
```

The question for every feature: **does the plugin author actually need to know this?** If not, the runtime absorbs it.

## Normal applications are first-class

The design must not require AI. A plugin with ordinary deterministic actions still gets typed client inference, resource identity, normalized state, automatic realtime projection, optimistic UI support, background execution, consistent errors, and a retry-safe invocation lifecycle.

Praxem should be useful for a normal application before AI enters the picture.

## AI-native, not AI-centered

The stronger reading of "AI first":

> AI participates naturally in the application architecture without becoming the architecture.

The same action serves every actor:

```text
human click      → todos.complete
AI decision      → todos.complete
scheduled job    → todos.complete
workflow step    → todos.complete
```

Which gives a usable definition:

> **AI-native means the architecture does not change when AI becomes an actor.**

Inference stays pluggable — Vercel AI SDK, TanStack AI, Mastra, a custom service, plain `fetch`, a hand-rolled `ReadableStream`. It arrives as composed context (`ctx.inference`, `ctx.model`, `ctx.agent` — the application names it), and Praxem never defines the abstraction. See [positioning](./praxem-positioning.md).

## Streaming application semantics, not tokens

A plugin converts any upstream stream into typed parts:

```text
provider stream → application mapping → typed Praxem parts →
validated protocol → client
```

Parts are domain artifacts: text, progress, finding, citation, resource, action state, approval request, result, document page, entity candidate. The framework cares about thread identity, message identity, part identity, schema, ordering, lifecycle, and subscribers — not which model produced the data.

Web Platform streams are the primitive rather than a bespoke abstraction:

```text
ReadableStream<unknown>
  → server-side schema validation
  → typed Praxem parts
  → WebSocket
  → client-side schema validation
  → ReadableStream<TypedPart>
  → cache / thread state / UI
```

TypeScript provides ergonomics; schemas provide runtime trust. Validate at trust boundaries: provider output, and network payload.

## Server owns truth, client owns projections

> **HTTP reconstructs truth; WebSocket keeps projections current. The WebSocket is not the database.**

HTTP carries canonical reads. WebSocket carries `resource.updated`, `resource.deleted`, `collection.invalidated`, `thread.part`, `thread.completed`, `session.updated`.

The client is a local state runtime, not a socket wrapper: an entity store of normalized resources with server versions, a collection store of references with freshness, and thread state reconciled by `threadId → messageId → partId → cursor`. Detailed in [client runtime](./praxem-client-runtime.md).

Its guarantees: one canonical entry per `ResourceRef`, monotonic versions, cursor-ordered threads, and recoverability from a canonical snapshot plus events after its cursor.

## Automatic projection, bounded magic

Plugin authors write domain code:

```ts
await ctx.store.todos.update(id, { completed: true })
```

and never `ctx.publish(...)`, `ctx.invalidate(...)`, or `ctx.socket.send(...)`.

Praxem automates what it can know safely: resource create/update/delete, versioning, normalized entity updates, declared collection invalidation, thread lifecycle, part reconciliation, session projection.

It does not infer arbitrary query membership, derived aggregates, cross-resource business meaning, optimistic results, or which filtered list an entity belongs to. The runtime stops at **identity plus declared relationships**; beyond that, plugins supply explicit policy.

For collections, the safe v1 is: resource change updates the normalized entity, a declared dependency invalidates the collection, and the client refetches it over HTTP. Correct without becoming a query engine.

Automatic projection requires that writes pass through an observable store integration — a tracked repository, not raw database calls. The generic contract is an open problem; the Todo spike should solve it concretely before Praxem generalizes it.

## Invocation lifecycle

An action returning does not mean the work is complete.

```text
pending → executing → validating → committing → committed → completed
```

with projection on its own lifecycle. The reliability rule:

> **Before commit, retry work. After commit, retry projection.**

If execute and commit succeed but publishing fails, canonical state has already changed — Praxem retries projection, never execution. That is what prevents duplicate side effects. Domain changes and projection intent should eventually be persisted at the same commit boundary. Detailed in [invocation lifecycle](./praxem-invocation-lifecycle.md).

## Background execution

Actions are location-independent. The same action runs in-process, on BullMQ, Temporal, an SQS worker, another Node process, or a custom runner, without plugin changes.

```text
Action     = definition of work
Invocation = one requested execution
Runner     = mechanism that executes it somewhere
```

Runners transport only invocation identity — `{ "invocationId": "inv_123" }` — and call back into `runtime.executeInvocation('inv_123')`. Praxem owns action lookup, context reconstruction, principal propagation, thread writing, validation, commit, projection, finalization, and errors. Bull and Temporal never become the source of truth for Praxem semantics.

The invocation id is the idempotency boundary: repeated calls must be safe, resuming finalization rather than re-running domain logic. Detailed in [runners and background execution](./praxem-runners-and-background-execution.md).

## Auth as a plugin

Authentication follows the same philosophy: an auth plugin defines user and session resources, sign-in/out actions, and MFA or OAuth parts. Session persistence belongs to the host framework.

```text
Auth Plugin      identity behavior
Session Contract portable session shape
Session Binding  TanStack / Next / Hono persistence
Praxem             propagation and enforcement
```

Detailed in [auth ideas](./auth-ideas.md).

## Framework independence

> A plugin must not know which full-stack framework, HTTP server, WebSocket implementation, background runner, auth system, or inference stack hosts it.

TanStack Start, Next.js, Hono, Fastify, plain Node, Bun. Adapters stay thin.

## The promise

> What if building an application meant mostly writing the part that makes your application different?
>
> Define your domain as plugins — resources, actions, and optional interaction parts — and let Praxem handle how that domain runs across server and client: typed contracts, realtime state, normalized caching, background jobs, streaming, threads, synchronization, retries, and recovery. Use whatever database, auth provider, AI stack, or full-stack framework you prefer.

Short: **Write the domain. Praxem handles the coordination.**

Expanded: _Praxem is a plugin-first application runtime for building typed, realtime software where AI can participate natively without becoming a separate architecture._

## Todo as the reference application

The Todo app is the pressure test. It should prove one plugin can support ordinary CRUD, typed inference, normalized cache, realtime updates, collection invalidation, thread execution, typed streamed parts, any AI provider, auth and session context, background execution through Bull or Temporal, worker retries, commit-safe projection, reconnect/resume, and no publish plumbing in ordinary actions.

If all of that stays understandable through the anatomy of one Todo plugin, Praxem is absorbing complexity rather than exposing it.

## Design test

> Does this make the plugin author write more infrastructure, or does Praxem absorb it?

Sophisticated internally, conceptually small externally. The developer writes what exists, what can happen, what it needs, and what can be shown. Everything else becomes runtime machinery.

---

## Review commentary

### Scoreboard against the reference-application list

The list above is a good acceptance suite. Where it stands after the spike:

| Requirement                                | Status                                                                              |
| ------------------------------------------ | ----------------------------------------------------------------------------------- |
| ordinary create/read/delete                | proven                                                                              |
| typed server/client inference              | proven, no codegen                                                                  |
| normalized cache                           | proven                                                                              |
| realtime resource updates                  | proven, two browser windows                                                         |
| collection invalidation                    | proven                                                                              |
| thread execution with typed streamed parts | proven                                                                              |
| arbitrary AI provider                      | proven with a fake; never tested with a real one                                    |
| reconnect / resume from cursor             | proven                                                                              |
| no publish plumbing in domain actions      | proven                                                                              |
| auth plugin and session context            | not started                                                                         |
| background execution, worker retries       | not started                                                                         |
| commit-safe projection                     | **not done, and currently wrong** — projection fires per store write with no outbox |
| resource versions                          | not done                                                                            |

Nine of thirteen. The four gaps are the four the sibling docs already prioritize, which is a good sign the docs agree with each other.

### This note and the adoption note disagree about the front page

"Normal applications are first-class" argues Praxem earns its keep before AI appears. The [adoption strategy](./praxem-adoption-strategy.md) argues the docs must lead with a scheduled agent that asks permission and survives a deploy, because a todo app makes the framework look like ceremony around a checkbox.

Both are right about different readers, and the pick matters: lead with CRUD and Praxem reads as tRPC with extra steps; lead with agents and the larger "normal app" audience never realizes it is for them.

The resolution is in this note's own idea. The hero demo should be **one flow where a human click and an agent invoke the same action** — the list updates identically either way, and the thread shows the agent's reasoning while the human's click shows none. That demonstrates the differentiation and the ordinary-app value in a single screen, and it is the literal picture of "the architecture does not change when AI becomes an actor".

### The origin story argues for a second plugin, and it would test untested code

The framework came from integrations repeating themselves, but the spike has only ever run **one** plugin. Everything about multi-plugin composition — namespace merging, cross-plugin resource references, the `AppActions` intersection at the type level, `pluginOf` dispatch across plugins — is unexercised code.

A second plugin, ideally an integration one (GitHub, Slack, Stripe), would test all of that, demonstrate the origin story directly, and likely make a better hero than Todo: it is the pain the author actually had, and an agent acting on integration data is the natural demo. Cheaper than it sounds, and it would probably surface the registry issues from the [registry note](./praxem-plugin-registry-and-versioning.md) as real failures rather than predictions.

### One decision still open across notes: where `store` lives

This note lists `store` among composed context facilities. The [anatomy note](./praxem-plugin-anatomy.md) argues a plugin's own stores belong in base context, since the plugin already declared them and Level 1 actions cannot work without them.

It is the same decision either way, and it sets how much ceremony a beginner plugin carries. Worth settling before the docs are written, because the answer changes every example in them.

### The tagline is memorable but audience-neutral

"Write the domain. Praxem handles the coordination." is the best line in any of these notes — but it describes a mechanism, not a buyer. Someone building an agentic ops tool cannot tell from it that Praxem is for them.

Pairing works: keep it as the tagline, and use the concrete line beneath it — _durable, resumable threads and typed realtime state for agents that write to your database._ One decision needed either way, since the README still leads with "AI SDKs solve inference", which this note demotes to an alternative.
