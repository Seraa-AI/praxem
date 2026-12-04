# Merging the Legal App's Action Runtime Into Praxem

## Status

Decision — 2026-08-22. The legal app (Seraa) had reached the same design from the
other direction, as plans 78/79/80 in its own repo, and had proven the hard part
with a type spike before writing any package. Rather than build the contract
twice, **Praxem is the primary home** and the legal app becomes a consumer.

This note records what each side won, what merges, and what has to be true before
the first integration can start.

The two designs are close enough that the merge list is short. That is the useful
signal: two independent derivations, months apart, produced the same shapes.

## What each side already agreed on

Recorded because it is the reason this merge is small, not because it needs doing.

| Shared conclusion                                                     | Praxem                                 | Plan 78                          |
| --------------------------------------------------------------------- | -------------------------------------- | -------------------------------- |
| an action returns a result, never a continuation                      | brief §3                               | invariant 2                      |
| the context type _is_ the dependency declaration — no second language | `context.ts:65`                        | invariant 1                      |
| the runtime never imports an inference stack                          | `createContextProvider`                | `InferencePort` + host factory   |
| the plugin owns persistence, built per request from the principal     | `StoreFactory`                         | the store slot                   |
| streaming belongs to the caller, not the action                       | `ThreadWriter`, no-op outside a thread | "the capability owns the stream" |
| a resource is a typed ref, not a string id                            | `resourceRef('todo')`                  | `resourceRef('document')`        |

## What Praxem wins, and plan 78 drops

### 1. There is no invocation context

Praxem's provider is `(env: RuntimeEnv) => T`. A provider declares no input schema,
so there is no invocation half, no merge, and no conditional third argument on
`invoke`. A `connectionId` arrives in the **action's own input**.

Plan 78 built an elaborate apparatus for the other answer: invocation halves that
merge with every key required, execution halves that intersect, a third argument
that vanishes when no provider declares an input, and duplicate-key rejection
across both halves. The spike proved all of it typechecks. It is still the wrong
trade — Praxem runs a complete realtime application without any of it.

**Three of the spike's twelve acceptance rows describe machinery that is not being
built.** Rows 5, 6 and 13 retire with the design they were testing.

### 2. Typed client dispatch comes from the app type, not a global registry

Plan 78 reached for `declare module` augmentation, on the grounds that a
cross-package registry gets compile-time ids no other way. Praxem's client derives
them from `App['_types']['actions']` — no augmentation, no global interface, and
the plugin stays a value rather than a declaration with a side effect.

Strictly better, and it is what makes 80's "typed client without codegen" real.

### 3. Everything above the action

Resources, parts, threads, topics, projection, the normalized cache, cursor
replay. Plan 78 has none of it and would have grown it badly, one capability at a
time.

### 4. Standard Schema over a hard zod dependency

Plan 78 wrote `z.ZodType` into the contract. `@standard-schema/spec` is the right
call and costs nothing.

## What plan 78 wins, and Praxem should take

Ordered by how much they cost to adopt later.

### 1. Nested `invoke` is untyped — and that was 78's stop condition

```ts
// context.ts:21
export type Invoke = (actionId: string, input?: unknown) => Promise<unknown>
```

Plan 78 called typed dispatch "the load-bearing requirement of the whole plan —
if it cannot be made to typecheck cleanly, stop and reconsider." The client is
typed; an action invoking another action is not. Cross-plugin calls are the thing
the plugin boundary exists to make safe, and today they are string-and-`unknown`.

Two shapes to choose between, and the choice is real:

- **Same-plugin invoke typed by construction.** If actions are defined through a
  builder that already knows the plugin (see item 3), sibling actions are in
  scope and their types are free. Cross-plugin stays explicit.
- **Module augmentation for the cross-plugin case.** Order-independent, which is
  why tRPC and Vite use it, and the spike proved it works. It reintroduces a
  global registry, which sits awkwardly beside the app-type approach.

Recommendation: do the first, and leave cross-plugin invoke untyped until a
second plugin makes the pain concrete. That is one plugin away.

### 2. `composeActionContext` is five hand-written overloads

**Landed 2026-08-23.** Variadic, with `context.test-d.ts` as the guard. One
correction to the reasoning below: the overload ladder was not the bug. The bug
was inferring facilities from a `context` property next to a context-sensitive
`execute`; once M2 moved binding into a factory, the variadic form composes
cleanly at any arity. Mutation-checked — degrading the intersection to a union,
or collapsing the return to `ContextProvider<object>`, both fail the build.

```ts
// context.ts:69
// Overloads spell the intersection out per arity: inferring it generically from
// a variadic tuple resolves too lazily and silently collapses to `{}`.
```

The comment is accurate about the naive attempt and wrong that it is unavoidable.
The spike composes an arbitrary tuple with recursive extraction plus
`UnionToIntersection`, asserted with `toEqualTypeOf` in both provider orders and
**falsified by mutation** — degrade the intersection to a union and the row goes
red. That removes the overload ladder and the five-provider ceiling.

### 3. The plugin's own store belongs in base context

Praxem's own plugin-anatomy note already argues this and calls it "the single
largest lever on the concept count." The Todo plugin shows the tax:

```ts
const readWrite = actionsWith(storeContext<{ todos: TodoStore }>())
```

The plugin declared its store in `definePlugin`; the action restates it in a
second vocabulary. Plan 78 put the store on base for a reason worth importing:
**persistence ownership is plugin-scoped, and nothing about it varies per
action.** Anything that varies per action is a provider.

This is the most invasive item, because actions are currently defined _before_
`definePlugin` sees them, so they cannot infer the store type. It needs a builder:

```ts
const todos = createPlugin('todos', { store: makeTodoStore })

const create = todos.action({
  input: CreateTodoInput,
  execute: (input, ctx) => ctx.store.todos.create(input), // typed, nothing composed
})
```

`composeActionContext` then means what the level table says it means — extra
facilities, not the plugin's own data — and Level 1 plugins never type the words
`actionsWith`, `storeContext` or `composeActionContext`.

### 4. `effect: 'read' | 'mutate'` instead of `readonly?: boolean`

Same information, but `effect` is the field the cron gate, the API tier and the
idempotency rule all key off. `readonly` reads as a model-facing hint; `effect`
reads as a property of the work. The legal app additionally needs the distinction
between an internal write and an external one, which a boolean cannot carry.

### 5. Agent exposure is default-deny

Praxem exposes every action to every caller. Plan 78's `exposure.agent` is
absent-means-false, so adding an action never silently widens what a model can
reach. For a professional product that is worth one field per agent-facing action.

The rest of 78's `exposure` (ui placement, api tier) can wait for a caller.

### 6. Output is parsed, always

Praxem validates input. Plan 78's conclusion after its own review: a schema nothing
checks is decoration. Parse output too — throw for `effect: 'read'`, throw in dev
and test regardless, and for a `mutate` that already wrote, raise loudly but
return the result rather than discarding a successful write.

### 7. Authorization, and the one failure that costs a client

Praxem's `topic.join` checks nothing, and a store bound to `organizationId` is not
an access-control boundary. Two things merge:

- **An action authorizes its own subject** (78's invariant 8). Only the owning
  action knows what a document permission is. Org scoping is a backstop.
- **The two-org isolation test, written before the scoping helper exists.** Seed
  two orgs, then prove that direct reads, parent-scoped reads, nested includes
  and raw queries all return zero rows from the other. Prisma `$extends` cannot
  intercept the last three, and each is a silent cross-tenant read.

For a product where two clients can be adverse parties, this is the one failure
that costs a client rather than a rebuild.

### 8. Resolution failure is a typed outcome

`ContextResolutionError { provider, reason, retryable }`. The ordinary failure is
a connection the user revoked last week, and it surfaces from machinery the
caller never mentioned. `retryable: false` is what stops a cron burning its
backoff against a token that will never work again.

## What neither side has

**Commit-safe projection.** Praxem's own scoreboard: _"not done, and currently wrong
— projection fires per store write with no outbox."_ The invocation-lifecycle note
already has the rule — before commit, retry work; after commit, retry projection —
and the implementation does not follow it yet.

**Mutation semantics.** Plan 79: idempotency keyed by org in Redis, the receipt
being the outcome record rather than a flag, `SET NX` for concurrent retries, and
the action as the transaction boundary. It is a hard gate in the legal app and
should be one here: **no mutating action reaches a cron, a queue or an API key
until it lands**, because three of those four callers retry and none can see
whether the previous attempt wrote anything.

**A second plugin.** Everything about multi-plugin composition — namespace
merging, cross-plugin refs, the `AppActions` intersection, dispatch across
plugins — is unexercised.

**Resource discovery.** `defineResource` is identity plus schema. There is no
`list`, no `search`, no `resolve`, no cursor. The legal app's first integration
supplies exactly this; see below.

## The first integration: mention search

The legal app's mention popover hand-rolls discovery for nine kinds — five with a
bespoke GraphQL query, four filtered client-side out of a fully loaded org-wide
list, and the five server-searched kinds disagree with each other about whether
the cursor is `perPage` or `take`, top-level or nested.

It is the right first target for a reason beyond usefulness:

| needs                        | mention search                           |
| ---------------------------- | ---------------------------------------- |
| WebSocket                    | no — HTTP only                           |
| projection (currently wrong) | no — read-only                           |
| idempotency / plan 79        | no — nothing mutates                     |
| auth plugin                  | no — principal from the existing session |
| a Nest WS adapter            | no                                       |

`createHttpHandler` is a portable `Request → Response` with no framework types in
it, so mounting it in a Nest controller is thin. **The first integration touches
none of the four things Praxem has not finished.** That is not a coincidence to be
grateful for — it is why this one goes first.

And it contributes rather than only consuming: discovery is the primitive Praxem is
missing. The contract to port already exists and already has paging in it —
`ResourceProvider.list/resolve`, `ResourceListInput`, `ResourceListResult` — and
it was written for provider resources but is correct as-is for native ones.

**Second: the integration plugin.** Calendar and Drive are already written against
a `PluginAction` shape that is Praxem's with different spelling, so the port is
mostly mechanical. It is also the origin story — the framework exists because
integrations kept rebuilding the same scaffolding — and, more usefully, it is the
**second plugin**, which is the only way to exercise namespace merging and
cross-plugin dispatch.

Both stay additive. GraphQL keeps serving everything else, on one database and
one session, for as long as it takes. If Praxem cannot coexist with this API for a
quarter it cannot coexist with anyone's, and that is far cheaper to learn here.

## Before any of it: publish 0.0.1

The integration cannot start against a workspace path. Publishing is also the
step that makes the packaging real, and there is a specific trap: a package that
ships ESM only has no `require` condition, the legal app's server runs jest in
CJS, and the whole spec file fails silently — a green suite with fewer tests in
it, not a red one.

**Verified already:** `require()` on the built `@praxem/core`, `@praxem/protocol` and
`@praxem/client` resolves and returns 34 / 6 / 10 exports. tsup's dual output plus
the `require` condition on every `exports` entry means that trap is already
avoided. It is worth keeping a test that says so.

What still blocks a publish:

| blocker                                                                                               | who                |
| ----------------------------------------------------------------------------------------------------- | ------------------ |
| `npm login` — `npm whoami` is currently empty                                                         | you, interactively |
| the `@noda` scope — unclaimed as far as an unauthenticated check can tell                             | you                |
| versions are `0.0.0` across all five packages                                                         | mechanical         |
| scoped packages default to **restricted**; without `publishConfig.access: "public"` the publish fails | mechanical         |
| no `license`, `description` or `repository` fields, and no LICENSE file                               | mechanical         |
| `workspace:*` deps only get rewritten by `pnpm publish`, never `npm publish`                          | process            |

The licence choice is a real decision, not a formality — it is the one thing here
that is expensive to change after other people depend on it.

## Order

```
M1  publish blockers, then 0.0.1                     ── unblocks everything
M2  store into base context + the plugin builder     ── biggest API change, do it before adopters
M3  variadic composeActionContext                    ── deletes the overload ladder
M4  effect, exposure.agent, output parsing           ── small, independent
M5  resource discovery: list / resolve / cursor      ── what mention search needs
M6  mention search in the legal app, HTTP only       ── first real workload
M7  the integration plugin                           ── second plugin, exercises composition
────────────────────────────────────────────────────────────────────────────
gate  commit-safe projection + plan 79 idempotency   ── before ANY mutating action
      reaches a cron, a queue or an API key
```

M2 before M6 matters: it changes every plugin ever written, and the cost of doing
it after the legal app has plugins is paid by the legal app.

The typed nested `invoke` question stays open until M7 makes it concrete. That is
deliberate — a second plugin is the cheapest way to find out which of the two
shapes is actually needed.

## Guard against dogfood bias

One application will shape the framework to itself. Two cheap guards, both from
the first-migration note and both worth keeping: the Todo app stays honest as a
second consumer, and a commit says so when something was built because the legal
app needed it. Later readers will want to know which decisions were general and
which were matter-management workarounds.
