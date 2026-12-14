# Praxem Internals

How the code actually works today, as of 2026-08-23. Not aspirational — every claim points at a file and a line, and where the implementation falls short of the design notes, this says so.

Read it top to bottom once; after that it works as a reference. Around 3,900 lines of source, so nothing here is more than a few screens away.

---

## 1. The shape of the repo

```
packages/protocol   wire frames, codec, error codes          no dependencies
packages/core       plugins, actions, runtime, threads        depends on protocol
packages/client     cache, transports, thread reducer         depends on core, protocol
packages/react      hooks over the client                     depends on client, core
packages/node-ws    /_ai upgrade, socket sessions             depends on core, protocol
apps/todo-start     reference app on TanStack Start
```

Dependencies point one way only: protocol knows nothing, core knows protocol, everything else knows core. That is why `@praxem/protocol` can define a topic as an opaque string — it has no idea what a resource is.

Two rules explain most of the file layout:

- **Nothing in `packages/` imports a host framework.** No TanStack, no Next, no Express. `node-ws` imports `node:http` types and `ws`; that is the deepest any package reaches.
- **Nothing in `apps/todo-start/src/todos/` imports transport.** The plugin is the portability test. `grep -r "import" apps/todo-start/src/todos/` should only ever show `@praxem/core`, `zod`, and sibling files.

---

## 2. The type spine

This is the part that is hard to hold in your head, so it comes first. Everything else is ordinary runtime code.

The goal: a developer writes a plugin, and the browser gets `client.actions['todos.create']({ title })` fully typed, with no codegen step. Here is the whole chain.

### 2.1 An action carries phantom types

`packages/core/src/action.ts:36`

```ts
export interface Action<In, Out, Facilities, Result> extends ActionDefinition<...> {
  readonly kind: 'action'
  readonly id: string
  readonly _types: {
    input: In extends StandardSchemaV1 ? InferIn<In> : void
    output: Out extends StandardSchemaV1 ? InferOut<Out> : Awaited<Result>
  }
}
```

`_types` is **never populated at runtime** — `defineAction` (`action.ts:52`) returns an object with `kind` and `id` and casts. It exists purely so a consumer can write `A['_types']['input']` and get the schema's inferred type without re-deriving it.

Note the output rule: if an `output` schema is declared, that wins; otherwise it falls back to `Awaited<Result>`, the inferred return type of `execute`. So an action without an output schema is still typed for the client — just not validated at runtime, which is why the runtime warns once at construction listing every action in that state.

> **Sharp edge.** `_types` is declared non-optional but never exists. Read `app._types.actions` at runtime and you get `undefined`. Recorded in `docs/ideas/praxem-plugin-registry-and-versioning.md` §5.

### 2.2 The plugin assigns names

`packages/core/src/plugin.ts:74` — `definePlugin` is where every name in the system gets set:

| Declaration           | Becomes          | Mechanism                                     |
| --------------------- | ---------------- | --------------------------------------------- |
| `actions: { create }` | `todos.create`   | `assign(action, 'id', ...)` (`plugin.ts:121`) |
| `parts: { progress }` | `todos.progress` | `setPartName` (`part.ts:71`)                  |
| `resources: { todo }` | `todo` (bare)    | `assign(resource, 'type', ...)`               |
| `topics: { board }`   | `board` (bare)   | `assign(topic, 'name', ...)`                  |

The author never types a namespaced string. Note the asymmetry — actions and parts are namespaced, resources and topics are not. That is deliberate (identity and routing names are global; behaviour names are scoped), and it is argued in the registry note.

`assign` uses `Object.defineProperty` with `writable: false`. Parts are different: a part is a **callable**, and a function's `name` is special, so `definePart` keeps a mutable box in a module-level `WeakMap` and exposes `name` as a getter (`part.ts:50-73`).

### 2.3 The app flattens plugins into one namespace

`packages/core/src/plugin.ts:136`

```ts
export type AppActions<Plugins extends readonly AnyPlugin[]> = UnionToIntersection<
  {
    [I in keyof Plugins]: {
      [
        K in keyof Plugins[I]['actions'] & string as `${Plugins[I]['id']}.${K}`
      ]: Plugins[I]['actions'][K]
    }
  }[number]
>
```

Read it inside out: map over the plugin tuple, and for each plugin remap its action keys with a template literal prefix, then intersect all the resulting records into one. The runtime does the same thing imperatively in the loop at `plugin.ts:180`, which is also where duplicates throw.

`AppParts` does the same with the namespaced part name. `AppResources` and `AppTopics` do it without a prefix.

> **Sharp edge.** Duplicate resource types _intersect_ at the type level and only throw at boot. And plugin ids themselves are never checked for uniqueness.

### 2.4 The client reads the app type

`packages/client/src/client.ts:26`

```ts
export type ActionCallers<A> = {
  [K in keyof ActionsOf<A>]: (
    input: ActionInputOf<ActionsOf<A>[K]>,
    options?: { signal?: AbortSignal },
  ) => Promise<ActionOutputOf<ActionsOf<A>[K]>>
}
```

`ActionsOf<A>` is `A['_types']['actions']` — the phantom field from 2.1, flattened by 2.3.

The runtime value is a nested `Proxy`, so both shapes reach the same dispatcher with no generated methods:

```ts
client.actions.todos.create({ title }) // reading code
client.actions['todos.create']({ title }) // when the id is a variable
```

Every action id is namespaced, so the proxy needs one rule: a property containing a dot is a full id, a property without one is a plugin and returns a sub-proxy.

React binds the app type once rather than at every call site:

```ts
export const { useAction, useResource } = createPraxemHooks<TodoApp>()
const remove = useAction('todos.delete') // input and output inferred
```

A factory rather than module augmentation, because an app can hold two clients — two tenants, an admin surface, a test harness — and a global registration cannot.

The app imports its own type across the server/client boundary with `import type { TodoApp }`, which erases at build time. That is the whole "typed client without codegen" trick: **types travel through a type-only import; values travel through the wire protocol.**

### 2.5 Why facilities are bound by a factory

This is the bug that shaped the API, so it is worth understanding rather than memorising.

`execute` is _context-sensitive_: its parameters have no annotations, so TypeScript can only check it after it knows the types they depend on. That forces a two-pass inference. In pass one, TypeScript fixes type parameters that appear in context-sensitive positions — **before** it has looked at a sibling `context:` property that would have told it what `Facilities` is. So `Facilities` fell back to its default, `{}`, and every `ctx.anything` became an error… or worse, `ctx` typed as `object` with no error at all at the definition site.

The fix is to bind facilities _outside_ the call that contains `execute`:

```ts
actions: (action) => ({
  create: action({ execute: (input, ctx) => ctx.store.todos.create(input) }),
  run: action.with(threadContext(parts)).with(inference)({ execute: ... }),
})
```

`action` is an `ActionFactory<PluginFacilities<Stores, Needs>>`: the plugin's stores, plus `services` when it `requires` any (`plugin.ts`). `.with()` returns a _new_ factory whose `Facilities` is the intersection, and whose provider is a closure that awaits both and merges (`action.ts:114`). By the time `execute` is checked, `Facilities` is already concrete.

`packages/core/src/context.test-d.ts` guards this end to end, and is mutation-checked: degrade the intersection to a union, or collapse the composed return to `ContextProvider<object>`, and the build goes red.

One more trick, `context.ts:48`:

```ts
export interface ContextProvider<T extends object> {
  (env: RuntimeEnv): T | Promise<T>
  readonly facilities?: T // type-only anchor, never set
}
```

Inferring `T` out of the return position `T | Promise<T>` is ambiguous for intersections. A plain property position is not. The anchor is never assigned at runtime.

---

## 3. Life of an action call over HTTP

Trace of `client.actions['todos.create']({ title: 'x' })`, in order.

**Browser**

1. `client.ts:97` — the Proxy intercepts `'todos.create'`, returns a function.
2. `transport.ts:25` — `httpTransport` POSTs to `/api/actions/todos.create` with the input as the body.

**Host**

3. `apps/todo-start/src/server/vite-plugin.ts` — Vite middleware on `/api` converts Node's `IncomingMessage` into a web `Request` and calls the handler. In production this is the only file that would change.
4. `core/src/http.ts:27` — `createHttpHandler` strips the prefix, matches `POST /actions/:id`, resolves a `Principal`, and calls `runtime.invoke`.

> `readJson` maps a JSON body of `null` to `undefined` (`http.ts`), because an optional input schema rejects `null` but accepts `undefined`. Without it every parameterless read 422s.

**Runtime** — `core/src/runtime.ts:93`

5. Look up `action` and `plugin` via `app.actions` / `app.pluginOf`. Unknown id → `RuntimeError('not_found')`.
6. Validate input against the schema if declared (`validateOrThrow`).
7. Create a `ChangeSet`. With `projection: 'on-commit'` it is subscribed to, so each mutation records its projection as it lands; with `on-success` (the default) everything is recorded when the action returns.
8. Build the `RuntimeEnv` (`runtime.ts:210`): principal, signal, trace, a store registry bound to this ChangeSet, a thread writer (real or no-op), and `invoke` for nested calls.
9. Resolve facilities — `action.context?.(env)` — then assemble `ctx`:

```ts
const ctx = {
  principal,
  signal,
  trace,
  invoke,
  ...(plugin.store ? { store: env.stores.forCurrentPlugin() } : {}),
  ...(plugin requires anything ? { services: servicesFor(plugin) } : {}),
  ...facilities,
}
```

`runtime.ts:136`. The plugin's own stores and services are base context; composed facilities layer on top.

**`ctx.services` is not a service bag.** The thesis says context is "composed, never a service bag", and this looks like one. It isn't one in the sense that matters: a plugin names each key it uses, typed by its own interface (`requires: { analytics: service<Analytics>() }`), and `defineApp` refuses an app that can't provide one that fits. The view is narrowed to the plugin's declared keys, so an app's other services stay out of reach. It is base context rather than a `.with()` facility for the reason stores are: it is declared once per plugin and no action varies in whether it has it. The view is built once per plugin (`serviceView`) out of getters, so one object serves every invocation and a read before `start()` fails with the service's own message. `bind` resolves per plugin, a binding first and the app's service second; a bound service opens with the app's, once per instance, named `${pluginId}.${key}` in lifecycle errors (`servicesToOpen`). What the compiler can't see, a plugin widened to `AnyPlugin` or composed in JavaScript, `defineApp` checks at boot: each required key provided, each binding naming an installed plugin and a key it requires.

**An invocation is not a transaction.** An invocation is the unit of identity, authorization, validation and lifecycle; a transaction is the unit of atomic database change. By default they coincide: one invocation, one transaction, nested calls joining it. `transaction: false` separates them for an action that waits on something outside the database. Its body runs with `tx` undefined and no `JoinedTransaction`, so `ctx.invoke` takes the top-level path: each child opens, commits and delivers its own transaction, and a caught child failure is just an error rather than a poisoned caller. Store writes go through `writesAlone` (`store.ts`), which routes each tracked write to `commitWrite` (`runtime.ts`): a transaction per write, holding the write and its projection record, so the two stay atomic with nothing spanning the body. Scheduling uses the held-schedule machinery with `atCall` set: each place is released as it prepares, in call order, to the outbox when it is transactional and to the runner otherwise, and the action awaits the last before its outcome, failed or not; a release that fails fails the action rather than its call, so an un-awaited one is neither lost behind a success nor a fatal unhandled rejection. Its scope is the attempt, not the intent, because a retry is not a replay and may take another path. For the same reason there are no automatic child keys: a step that must not repeat names its own `requestKey`, which `invoke`'s claim then dedupes, fences and checks against its input. `ctx.invoke` refuses a `transaction: false` action from inside a transaction, before `invokeNested` or a thread turn, since it can't leave the transaction it would join. What its steps commit, a failed step's `invalidate` included, is folded into the action's own change set, which then records nothing itself. None of this is durable execution: a retried body runs from the top, and resuming a workflow is the application's (or a later design's) job. Four boundaries, kept apart: the invocation (identity and lifecycle), the transaction (atomic change), the job (delivery and retry), and the workflow (the application's progression). A job delivers an invocation, an invocation can hold several transactions, and a workflow can span several invocations.

10. Run `execute`. A throw is wrapped by `asRuntimeError` (`runtime.ts:319`) and nothing is published — though see the caveat in §5.
11. Validate output if a schema was declared. A read that fails its own schema throws; a mutation that fails after committing is reported through `onWarning` and still returns, because discarding a successful write to punish a schema mismatch loses more than it protects.
12. Return `{ output, changes }`.

**Back out**

13. `http.ts` — `wireChanges` converts the ChangeSet into `WireChange[]`, and `envelopesFrom` lifts out whatever the action declared with `returns`. The response is `{ data, changes, resources }`.
14. `client.ts` — `applyChanges` folds the ChangeSet into the cache (updated → `writeEntity`, deleted → `deleteEntity`, collection → `invalidateCollection`), and `applyResources` normalizes the envelopes. Between them, an HTTP-only client stays correct with no socket at all — and a **read** stays live, which a ChangeSet alone cannot do because a read mutates nothing.
15. Cache listeners fire → `useSyncExternalStore` re-renders whatever was subscribed.

---

## 4. Life of a thread execution over WebSocket

Trace of clicking Execute.

**Browser**

1. `client.ts:213` — `thread(id).send({ parts: [...] })` puts a `thread.send` frame on the socket. If the socket is not open the frame is queued and `connect()` is called (`transport.ts:125`).

**Host**

2. `node-ws/src/index.ts:32` — the upgrade handler accepted this socket earlier, resolved a principal once, and built a `Session`.
3. `core/src/session.ts:24` — `handle()` switches on the frame type and calls `threads.send(...)`. Everything here is transport-free; `node-ws` only supplies a `send` function.

**Thread runtime** — `core/src/thread-runtime.ts:16`

4. Create the thread if missing.
5. Write the **user message**: `message.started`, one `message.part` per outbound part (`resource`, `command`, `text`), `message.completed`. The request is now durable history, not a side channel.
6. Open the **assistant message** with `message.started`.
7. For each `command` part, `runCommand`: write an `action` part with `status: 'running'`, then `runtime.invoke(...)` with `thread: { threadId, messageId }`, then rewrite **the same part id** with `completed` or `failed`. Reusing the id is why the UI shows one row that transitions instead of three stacked rows.

**Inside the action**

8. Because the invocation carries a thread, `env.thread` is a real writer (`runtime.ts:247`) rather than `nullThreadWriter` (`thread.ts:66`). The action calls `ctx.thread.write(todoParts.progress({...}))`.
9. The writer validates the payload against the part's registered schema **before** persisting (`runtime.ts:249`) — a bad payload never reaches a client.
10. `emitThreadEvent` (`runtime.ts:196`) appends to the thread store, which returns a **cursor**, then publishes a `thread.event` frame to the thread topic.

**Text streams as appends.** `writer.text(delta)` emits `message.part.delta` carrying only the addition; the client concatenates in cursor order. Structured parts keep sending whole snapshots — a progress bar or an action row is small, and replacing it entire is simpler.

The earlier design re-sent the accumulation on every token, which is quadratic: measured at **13.62 MB of durable log for a 27 KB answer**, versus 0.11 MB as deltas. Snapshots were chosen for idempotence under out-of-order delivery, but the log is cursor-ordered and `applyThreadEvent` already refuses anything at or before its cursor — so it was paying quadratic bandwidth for a guarantee that already existed.

**Transient parts are streamed, never logged.** `definePart({ transient: true })`, or `part(data, { transient: true })` for one write. A transient event is published with **no cursor**, so it reaches whoever is watching now and is absent from any replay — which is what keeps "connecting…" and "thinking…" out of a thread that gets read back as evidence. The client applies it without advancing its cursor, or a reconnect would resume past durable events it never saw.

**Back out**

11. The backplane fans the frame to every subscribed session; each session's `send` writes it to its socket.
12. `client.ts:274` — `applyThreadFrame` validates the part against the app's part schemas (passed as `parts` to `createClient`), drops it if invalid, then runs the reducer.
13. `thread-state.ts:32` — `applyThreadEvent` ignores any event at or before the current cursor, then upserts the part **by id**.
14. Listeners fire; `useThread` re-renders.

Meanwhile the same action's store writes are travelling the _other_ path from §3 — resource topics — which is why a second window watching the Todo updates without ever joining the thread.

---

## 5. Stores, the ChangeSet, and projection

`core/src/store.ts`

A plugin's store is wrapped, not trusted:

```ts
return { todos: resourceStore('todo', impl, { collection: 'todos.list' }) }
```

`resourceStore` (`store.ts:28`) returns an object that prototypally inherits from `impl` and carries a `BoundStore` under a symbol key (`store.ts:44`). At invocation time `trackStores` (`store.ts:114`) walks the record and replaces each bound store with a wrapper (`store.ts:129`) that calls through and records:

| call          | records                                                             |
| ------------- | ------------------------------------------------------------------- |
| `create`      | `updated` for the new entity, plus `invalidated` for the collection |
| `update`      | `updated` with the returned entity                                  |
| `delete`      | `deleted` for the ref, plus `invalidated`                           |
| `get`, `list` | nothing                                                             |

That is the entire mechanism behind "no publish calls in domain code". It also defines the boundary precisely: **a write that does not go through a bound store is invisible to Praxem.**

`ChangeSet` (`store.ts:59`) dedupes by `type:id` and notifies `onCommit` listeners as each mutation lands. `Runtime.projectChange` (`runtime.ts:160`) maps a change to a topic through the `TopicScheme` and publishes.

**Two projection modes** (`RuntimeOptions.projection`):

- `on-success` (default) — hold everything until the action returns, then record it to the outbox.
- `on-commit` — record as each store call returns. A watcher sees `pending → running → completed` during a long action, at the cost of publishing writes a later failure rolls back.

Either way delivery goes through the outbox, at least once, and a failed mutation publishes invalidations for what it touched. The outbox is not atomic with the data: intent is recorded inside the transaction callback, so a commit that then fails can deliver a projection for a rolled-back write, followed by its repair. The full set of conditions is the docs site's [guarantees](../apps/docs/content/docs/guarantees.mdx) page.

---

## 6. Topics, sessions, and replay

**The app owns the vocabulary.** `@praxem/protocol` defines `type Topic = string` and nothing else (`protocol/src/topics.ts`). Meaning lives in a `TopicScheme` (`core/src/topics.ts`):

```ts
thread(threadId)             → `thread/${threadId}`
resource(type, id)           → `resource/${type}/${id}`
collection(name, key?)       → `collection/${name}`
threadIdOf(topic)            → inverse, so nothing else parses a topic string
```

`threadIdOf` exists so `Session.replay` can ask the scheme whether a topic is a thread rather than pattern-matching a string. Swap the scheme and every topic in the system changes shape without touching the protocol, the client, or plugin code.

**Session join is replay-then-ack** (`session.ts:50`):

1. Subscribe to the backplane for that topic.
2. If it is a thread topic, read events after the client's cursor and send them.
3. _Then_ send `topic.ready` with the last cursor.

Ordering matters: acking first would leave a window where live events arrive before the replayed ones.

**The client reference-counts** (`transport.ts:169`). Ten components watching `todo:123` produce one `topic.join`; the last unmount produces one `topic.leave`. `rememberCursor` tracks how far each topic has been consumed, and on reconnect `rejoinAll` (`transport.ts:195`) re-joins everything _from those cursors_ — which is the entire reconnect story from the client side.

> **Sharp edge.** `topic.join` performs no authorization. Topic names are routing keys, not capabilities. Anyone with a socket can join `resource/todo/anything`.

---

## 7. The client cache

`packages/client/src/cache.ts` holds two invariants, and everything else in the file exists to serve them:

> 1. For every resource identity the cache holds **at most one canonical snapshot**, and only a strictly newer server version may replace it. Collections never own resource data; they only reference it.
> 2. Every canonical change **invalidates and notifies** every derived view that depends on it.

The second is the one that is easy to half-do: dropping a memoised array is not enough, because nothing re-reads a view whose listeners never fired.

### Storage

```ts
entities    Map<EntityKey, { ref, value, version }>   one canonical copy
tombstones  Map<EntityKey, version>                   deletes, with when they died
collections Map<name, { refs, stale, revision }>      membership as keys
dependents  Map<EntityKey, Set<collection>>           reverse index
resolved    Map<name, unknown[]>                      memoised dereference
```

`dependents` is what keeps an update proportional to what it affects. Without it every entity write walks every collection times every ref it holds — fine at three collections, not at a thousand.

`resolved` exists because `useSyncExternalStore` compares snapshots by identity: a freshly mapped array per read is an infinite render loop. For the same reason an unresolved collection returns a **shared constant** rather than a new object.

Keys are length-prefixed (`4:todo:123`) because `foo:bar` + `baz` and `foo` + `bar:baz` collide under a naive `type:id`, and two resources sharing a cache entry is the worst failure this store can have.

### One door

`applyProjection` is the only way canonical state enters — HTTP envelopes, socket frames and hydration all pass through it — which is what makes ordering and notification identical regardless of transport. It:

1. rejects a write against a tombstone unless it is provably newer (a stale update cannot resurrect a delete; a genuine recreation can);
2. rejects a version older than or equal to what is held, falling back to identity comparison only when versions are absent on both sides;
3. writes, then notifies the entity's watchers **and** every collection in `dependents`.

An entity appearing or disappearing also marks its collections stale, since the client cannot know whether a filtered list would still contain it.

### Complete snapshots, enforced

A projection must be a whole resource. `createClient({ resources })` takes the schemas and validates each payload, so a summary that shares an id — a list returning `{ id, title }` for a record that also has a description and a status — is **dropped rather than allowed to narrow the record**.

That is what lets Praxem skip the field-level merge machinery that GraphQL caches need. It works because Praxem controls the resource contract: a projection is a declared resource or it is not applied.

Validation is synchronous whenever the validator is, so two frames cannot reorder.

### Collections stay deliberately dumb

`invalidateCollection` marks stale and bumps a **revision**; it never guesses membership. A refetch captures the revision before it leaves and discards its own membership if it moved, so a response that departed before an invalidation cannot mark the collection fresh after it. The entities it carried are still applied — a stale membership does not make the records it named wrong.

### Not built, by choice

Garbage collection and optimistic layering. Entities live until the page reloads, and optimistic writes would have to go through the one door as canonical, which is wrong. Both need a layer above the canonical map rather than changes to it, and the one door is what makes adding that possible later.

## 8. React bindings

`packages/react/src/hooks.ts` — thin selectors over the client, no state of their own beyond request bookkeeping.

- `useResource({ type, id, load? })` — subscribes to the entity and joins its resource topic for the life of the subscription. `load` runs when the cache has no copy (opening a detail page directly), because a _read_ produces no ChangeSet and therefore normalizes nothing on its own. The guard at `hooks.ts:51` keys off the id, not the entity, so a load that fails to land cannot loop forever.
- `useCollection(name, source)` — HTTP read on mount, refetch when the server says stale. Deliberately does **not** retry on error (`hooks.ts:124`), because a failed read leaves the collection stale and would re-trigger the effect that just failed.
- `useAction(id)` — imperative call plus pending/error state.
- `useThread({ id })` — id may be undefined (nothing joined, send/stop are no-ops), so a page can render before its resource loads.
- `useConnection()` — the socket status, for showing people whether they are actually live.

`PartRenderer` (`react/src/parts.tsx`) dispatches on `part.name` into a record typed by the app's parts. It is the one place a precise mapped type is read as a dynamic record; the payload was already validated by the client, so the props match.

---

## 8b. Discovery

A resource may implement two optional methods, declared through the same kind of
factory the actions use (`resources: (resource) => ({ ... })`, so `ctx.store` is
typed):

```ts
list(input: ResourceListInput, ctx)      // { query?, limit?, cursor?, filter? }
resolve(ids: string[], ctx)              // batch by identity
```

Reached as `runtime.list(type, input)` / `runtime.resolve(type, ids)`, over HTTP
at `POST /resources/:type/{list,resolve}`, and from the client as
`client.resources.list('todo', { query })`.

Three deliberate choices:

- **Uniform input across every resource.** The pain being fixed is not the
  absence of search — it is six hand-rolled searches disagreeing about whether
  the page size is `perPage` or `take` and whether the cursor is nested.
- **Results come back as envelopes**, so anything discovered is normalized by
  identity on arrival. A mention popover gets live entities, not detached copies.
- **The cursor is opaque to the caller.** The resource decides what it encodes —
  an offset in the Todo app, a keyset elsewhere — and callers may only pass it
  back.

A resource with no `list` raises `not_found` rather than returning an empty page,
so a missing implementation can never be mistaken for a missing record.

## 8c. Middleware

Middleware wraps an invocation at three levels, composed **app → plugin → action**
so broad policy sits outside and a plugin cannot order its way around an app-wide
rule.

```ts
const requireUser: Middleware = async (ctx, next) => {
  if (!ctx.principal.userId) throw new RuntimeError('unauthorized', 'Sign in required')
  return next()
}
```

Wrapping rather than vetoing is the point. A guard that only answers yes or no
cannot time a call, attach a trace, log what an action decided, release a lock in
a `finally`, or return a cached result — and each of those arrives shortly after
authorization does.

### Scoping a rule

An app-wide rule usually has principled exceptions — "every call needs a session"
cannot cover the plugin that creates sessions, and a health check has to answer
before anyone has one:

```ts
middleware: [audit, scope(requireSession, { except: [sessionPlugin] })]
```

Plugins are named **by reference**, not by id string, which buys three things a
predicate does not: renaming the plugin's id follows automatically, deleting the
plugin stops it compiling, and `defineApp` rejects a scope naming a plugin that
is not installed — so an exemption left behind after a removal is a startup error
rather than a rule that silently covers nothing.

Writing it as an exemption rather than an opt-in keeps the default safe: a plugin
added next month arrives **protected**, and this line stays the answer to "what is
reachable without a session?"

Exemptions live where the app is assembled for the same reason — a plugin that
could declare itself exempt would be a plugin granting itself permission.

`when` and `unless` remain as the escape hatch, for rules that key off an effect,
a discovery read, or an action id pattern rather than a plugin.

Two more properties worth knowing:

- **Denial is a throw.** An action that must not run must not be able to continue
  by accident, and a thrown `RuntimeError` already carries a code the transports
  map to a status.
- **Discovery runs the same chain.** `list` and `resolve` are access paths too, and
  a check that only guards actions leaves reads open — reading another tenant's
  records is a breach even when nothing is written.

Plugin middleware is typed with that plugin's stores, so an ownership check can
load the record it is guarding. `ctx.input` is the validated input, and the value
a middleware returns instead of calling `next()` becomes the result.

## 8c-2. Optimistic send

`thread.send` shows the message before the server has acknowledged it. An input
that clears into silence for a round trip reads as a dropped message, and a
thread is the surface where that matters most — it is meant to be a record of
what was asked.

The client names the message (`clientId`), the server echoes that name back on
`message.started`, and the reducer replaces the local copy **in place**: same
position, no duplicate, no jump. Until the server's first part arrives the local
parts stay on screen, so nothing blinks; the first durable part replaces them
because the server's are canonical.

Without the echo the client has two bad options — wait for the round trip, or
show a copy it can never match, and render the message twice. (It did exactly
that until the echo was wired up.)

## 8c-3. A thread is a conversation

The runtime's activity **is** the transcript. Whether work was started by a
click, a cron, or a model calling a tool, what lands in a thread is the same
thing: a request, and an account of what happened. So it renders the way a chat
reads — prose first, machinery quiet underneath — rather than as a stack of
cards ordered by time.

That is a rendering decision with teeth. A card-per-part view answers "what
events occurred". A conversation answers "what happened, and why" — which is the
question anyone reading a thread back actually has, and the only one that
survives being read months later as evidence.

`ThreadView` in `@praxem/react` ships conversational defaults for the builtin
parts, so an app gets a readable thread without writing one:

| part       | renders as                                           |
| ---------- | ---------------------------------------------------- |
| `text`     | prose — the content                                  |
| `action`   | one quiet activity line, not a card                  |
| `command`  | nothing — its readable half is the accompanying text |
| `resource` | an inline mention                                    |

Three consequences worth stating:

**A click is phrased as a request.** The Todo app sends `Run “Draft the memo”`
alongside the command part, because a transcript that opens with a command card
records something nobody would have said.

Hiding the command outright was wrong, though: a programmatic sender — a script,
a cron, another service — often sends the command _alone_, and suppressing it
left a blank bubble where the request should be. So it is hidden only when the
turn already says what was asked.

**An action speaks its outcome.** `ctx.thread.text(...)` rather than a result
part, so the answer is the assistant's line rather than a card the reader has to
interpret.

**Transient parts are retired when a message completes.** A status line is
live-only by definition, and a completed message _is_ the transcript — so
`applyThreadEvent` drops them on `message.completed`. Without that, "Done 100%"
sits under a finished answer forever. The client already knows which parts they
are: a transient event carries no cursor, which is the same signal read twice.

## 8d. Live resource parts

A `resource` part is `{ type, id }` — which is also a cache key and a topic. So a
mention in a thread renders through `useResource({ type, id, resolve: true })`
rather than as text, and the card stays current:

```
Thread, 10:02   "Marked the NDA as reviewed."   [ NDA · reviewed ]
                                                        ▲
                Someone edits it at 10:40 ──────────────┘   the card updates
```

`resolve: true` hydrates through discovery when this client has never loaded the
record, which is the normal case for a thread opened cold — and it works for any
resource that implements `resolve`, without the renderer knowing which action
would fetch it.

This is what a chat transcript cannot do. The narrative stays a log of what was
said; the artifacts it names stay current. For a product where the thread is
evidence, "what did it look like then" and "what does it look like now" are
different questions, and this answers the second honestly instead of pretending
a stale snapshot answers the first.

## 8e. Error vocabulary

A plugin raises `errors.notFound(...)`, `unauthorized`, `forbidden`,
`badRequest` or `conflict` to say **what** went wrong; the transports decide
**how** it is reported. A plain `Error` can only be classified as
`action_failed`, which is why a missing record used to reach the client as a 500.

```ts
if (!todo) throw errors.notFound(`No todo with id ${input.todo.id}`) // 404
```

A code also carries whether repeating the request could help, because a caller
with a retry budget has to decide that and the code alone was not enough to.
`retryableForCode` in `@praxem/protocol` holds the default — next to
`statusForCode`, for the same reason — and a throw site overrides it where the
code genuinely answers both ways. `conflict` is the only one that does: a request
key reused for different arguments is refused forever, and one held by a live
attempt is free as soon as that attempt ends.

| `retryable` | means                                                        | who sets it                                                                                                       |
| ----------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `false`     | the request is the problem; repeating is refused identically | `bad_request`, `unauthorized`, `forbidden`, `not_found`, `validation_failed`, `aborted`, and a reused request key |
| `true`      | only the moment was wrong                                    | a contended request key                                                                                           |
| `undefined` | the runtime does not know                                    | `action_failed`, `internal`                                                                                       |

`undefined` is a real answer. Reading it as terminal would dead-letter every
transient failure a driver used to survive, so the caller's own policy stands.

A refusal that is temporary _and_ bounded also carries `retryAfterMs`, which is
what lets a caller defer rather than attempt. A contended key is the case: the
claim on it is leased, so the refusal cannot outlast the lease. Over HTTP it
arrives as both the field and a `Retry-After` header. `isTerminal(error)` and
`retryAfterOf(error)` are the predicates a driver reads; `deliver` in the Todo
app maps them onto BullMQ's `UnrecoverableError` and `moveToDelayed`, and the
second of those does not spend an attempt — which is what stops work refused by a
dead process's claim from racing a retry budget it cannot win.

## 8f. Agent exposure

`await runtime.tools({ principal, thread, filter })` describes the app's actions
for whatever agent stack the app picked, filtered by the guards as the `'agent'`
surface. Two decisions carry the design:

**Format-neutral.** `input` and `output` are the action's own Standard Schema
values, not JSON Schema. Vercel AI SDK and Mastra both take schema objects and
convert internally, so emitting JSON Schema here would force a lossy conversion
on every caller and pick a winner between formats Praxem has no stake in. An
adapter is a `.map()`.

**No side door.** `descriptor.call` goes through `invoke`, so a tool call meets
the same validation, middleware, commit boundary, idempotency and projection as
a button click. That is what makes the thesis a property rather than a slogan —
and it is visible in the reference app's log, where an agent's `todos.execute`
produces the same `[audit]` line and the same nested `todos.start` transition
that the Execute button does.

Binding a `thread` is what puts the work in the conversation: an action's parts
are written to the agent's assistant message, so a progress bar and a result
card render inside the agent's reply with the renderer that already existed.

**Turns are serialised per thread.** A thread is a conversation, so two turns
running at once interleave their messages and produce a transcript nobody said —
`user, user, assistant, assistant` for two questions each meant to be answered
before the next was asked. Sending a second line before the first is answered is
normal use rather than an error, so turns queue instead of being refused; the
queue is per thread, so one slow conversation cannot stall another, and it is
bounded, because serialising without a ceiling turns a fast sender into unbounded
memory.

The running turn is tracked **by the message it is producing**, not by its
thread. Keyed by thread alone, a finishing turn clears whichever turn happens to
be running by then — after which `stop` has nothing to cancel and the work runs
on regardless.

`stop` bumps a generation as well as aborting, so a turn still waiting its go
does not start afterwards. Cancelling only the running turn would look, from
outside, like stop did nothing: the next queued turn would begin immediately.

**A message with no command** goes to the action its thread's definition
declares. A command part is an explicit "run this action"; a message without one
is a request in words, and what answers it is a property of the work rather than
of the process serving HTTP — so it is declared by the plugin that hosts the
conversation:

```ts
threads: (thread, plugin) => ({
  conversation: thread({
    parts: [plugin.parts.progress, plugin.parts.result],
    messages: { action: plugin.actions.reply },
    access: todoThreadAccess,
  }),
})
```

An action, never a callback. A free-form handler would be a second execution
path with no validation, no middleware, no commit boundary and no idempotency —
every guarantee an action already has, given up for the case that needs them
most. Routing to a declared action means a reply written by a model meets the
same rules a button press meets, and shows up in the transcript as an `action`
part like any other call.

A thread records its `definitionId` when it is created, and that is what the
routing reads. An app declaring one kind of thread need not name it on send; an
app declaring several must, because guessing would pick a security policy on the
sender's behalf. An app declaring none keeps threads that hold messages and
answer nothing, which is inert rather than broken.

The orchestrator itself is a _capability_, injected the way inference is:

```ts
reply: action.with(threadContext(todoParts)).with(agent)({
  input: z.object({ text: z.string() }),
  execute: (input, ctx) =>
    ctx.thread.pipe(
      ctx.agent.reply(input.text, {
        tools: await ctx.tools(),
        history: await ctx.transcript({ limit: 10 }),
        signal: ctx.signal,
        partId: ctx.thread.partId,
      }),
    ),
})
```

`ctx.tools()` resolves to this app's actions described for a model and bound to the
current invocation, so a tool call runs as the same principal and lands in the
same message. `ctx.transcript()` is what was actually said, folded out of the
durable log rather than taken from the client — the socket is not the database,
and a client that sends its own history can rewrite what the model believes was
said. Both are on the context because an agent composed into an action must not
have to reach back for the runtime it is already executing inside.

`apps/todo-start/src/server/agent.ts` is the whole adapter, and its dropped
cases are the point: `start-step` describes the shape of one library's agent
loop, and putting it on the wire would teach Praxem's protocol a concept it has no
use for. `textStream` does the mapping, so the adapter is a filter rather than a
loop.

One constraint adapters inherit: **tool-calling vendors require a top-level
object schema**. `todos.list` takes an _optional_ object, which converts to JSON
Schema with no `type` and is rejected by the provider. Unwrapping the optional
belongs in the adapter, since it is a constraint of the format being adapted to.

## 8g. Background jobs

**A job is a deferred invocation.** That is the whole model, and it is the
reason this needed roughly a hundred lines rather than a subsystem:

```ts
await ctx.schedule('todos.execute', { todo }, { delayMs: 30_000, key })
```

A job that ran through some separate job runtime would need its own validation,
middleware, commit boundary, idempotency and projection — and would drift from
the ones actions already have. Instead the worker calls `invoke`, so work
scheduled for 3am meets exactly the rules a click meets. It also means jobs
inherit the thesis: the same action runs from a button, a model's tool call and
a queue, and the thread reads the same in all three.

Three decisions carry it:

**The principal is captured at schedule time.** A job that ran as "the system"
would quietly escalate — every authorization rule an action relies on is written
against a principal, and a queue is not a reason to stop asking who is asking.

**Input is validated at the call site**, not in the worker. A payload that
cannot satisfy the target action's schema is a bug worth hearing about now, not
at 3am in a process nobody is watching.

**The job id becomes the request key.** That is what makes an at-least-once
queue safe to point at a mutating action: a redelivery replays the first
outcome through the idempotency store instead of executing twice. A job
scheduled with `replace` adds its arming, so it runs even when its key already
ran.

**An event is a fan-out of schedules, not a bus.** `ctx.event.emit` schedules
each subscribed action with the payload, through the same held path as
`ctx.schedule`, so a reaction inherits all three decisions above and the
commit boundary besides. A bus would have needed its own delivery, retry and
ordering story, and its handlers would have been a second kind of code beside
actions. Subscriptions are resolved once, at boot — their action identity in
`defineApp`, their runner through `runnerFor` — so a runtime that starts is one
whose every emit can queue. A reaction's key is `<request>:event:<n>:<action>`:
one count per emit, not per reaction, so a retry across a deploy that added a
subscriber records the same ids. `runtime.emit` keys by the caller's `key`, the
event and the action, and prepares every reaction before queuing any.

The queue port is `enqueue(job, options)`, with `consume` for processes that
run jobs, `cancel` for runners that can take one back, and `state` for runners
that can say what they hold (`runtime.scheduled`), because that is all the
runtime needs from a queue. Retries, backoff, dead letters, concurrency and
priority belong to the driver, which already has opinions about all of them. The
reference app's BullMQ driver is about forty lines, and an unset `REDIS_URL`
swaps in an in-process one that needs no infrastructure.

A driver's own options reach plugin code without core learning them.
`RunnerOptions` is an empty interface the application widens, one entry per
runner name: `background: { priority, attempts }`. `ctx.schedule` takes a
runner's options only with that runner named, so an option for one driver can't
be handed to another that ignores it. `JobOptions` remains for options every
runner accepts. Declaration merging rather than a type parameter, because a
plugin is written without knowing which app installs it.

`ctx.schedule` takes an Action object, as `ctx.invoke` does, so a scheduled call
is checked against the target's schema at the keystroke that wrote it rather
than at 3am in a worker.

**A job that narrates opens its own turn.** `ctx.schedule(action, input, { threadId })`
names a thread, and `runJob` starts an assistant message in it before invoking.
Without a thread the action runs with the null writer and every part it writes is
discarded — the work happens, the resource projects, and the thread stays empty,
which reads exactly like a job that never ran.

Only the thread, not a message: whatever message the scheduling action was
writing into is long closed by the time the job runs, and appending to a finished
conversation reads as work arriving from nowhere.

A scheduled run is **recorded on the resource**, not held by the browser that
asked for it. `todos.schedule` writes `scheduledFor`, so the countdown appears in
every open window and survives a reload, and `todos.start` clears it — the
countdown disappears because the Todo changed, not because a component knew
about a timer. Anything a user can observe about a resource belongs to the
resource.

The worker contract is `runtime.runJob(job, runJobOptions(jobId, delivery))`: the job id, and the attempt as the runner counts it, absent when it doesn't. The reference app runs
it inside the web process, which is what lets the in-memory backplane reach
browsers watching a Todo — a scheduled run turns the row `running` in a window
nobody is touching. **A separate worker process needs a backplane both processes
share**; the port exists, the Redis implementation does not.

## 8h. Grouped resources

`parentId` on a Todo is one field, and it is what turns a flat list into a plan:
a parent is a goal, its children are the work, and running the parent runs them
in order. It exercises three things a real app needs, and each one exposed a gap.

**A store declares which collections an entity belongs to.** A single fixed name
only works while every entity of a type belongs to the same one list. The moment
records are grouped — subtasks under a parent, documents in a matter, messages in
a channel — membership depends on the entity:

```ts
collections: (todo) => [
  'todos.list',
  todo.parentId ? `todos.children:${todo.parentId}` : 'todos.roots',
]
```

`update` now reads the before-state so a move between groups invalidates the list
it left as well as the one it joined; without that a reparented record lingers in
its old parent until something unrelated refetches. `todos.move` is the action
that exercises it, and it is visible: moving a step out takes the parent from
`0/2 steps` to `0/1` and puts the Todo back at the root, in a window nobody
touched.

**There is no "todo tree" subscription.** The UI is a root collection plus one
children collection per expanded parent, each invalidated precisely. Nothing
watches a shape; small lists know when they changed.

**A nested invocation can own its own turn.** `ctx.invoke(id, input, { threadId })`
opens a message in that thread rather than appending to the caller's. Inheriting
is right for a step of the same turn — `todos.start` belongs in the message that
started it — and wrong when the callee owns a transcript: a plan runner would put
every step's detail in the parent's thread and leave each step's own thread
empty, so opening a step that plainly ran would show nothing.

The result is two readable levels: the parent narrates the sequence, each step
narrates its own detail.

## 8i-2. Idempotency

`requestKey` names an intent. With an idempotency store configured, Praxem accepts
one runtime outcome for it; an Action body may execute more than once after a
process dies, because the queue and the lease are deliberately at-least-once.
Four things make that boundary precise.

**The key includes the action.** `org:user:action:requestKey`. A client that
generates one key per user gesture will reuse it across whatever that gesture
calls, and keyed by request alone the second call returns the first's stored
result instead of running.

**The same key with different arguments is refused.** Returning the stored
result would be wrong; running would be worse, because the caller believes they
are deduplicating while two different things happen. Refusing is the only answer
that cannot silently do the wrong one. Arguments are fingerprinted with sorted
keys, so a retry serialised in a different order is still recognised as the same
request.

**The completion fence runs at the transaction boundary.** An idempotency store
backed by the application database can join that transaction. Redis cannot, so
a crash after the domain commit but before accepted completion remains a
dual-write window. An application outbox, authoritative journal, or downstream
idempotency API closes that window; Praxem does not claim a cross-system
transaction it cannot provide.

**A claim has a renewable lease and an attempt token.** Without expiry, the
first process to die blocks the intent forever. A healthy process renews while
the Action runs; a dead one stops renewing and can be replaced. Conditional
renewal and completion prevent an old attempt from returning or projecting an
outcome after it loses ownership.

Because renewal exists, the lease is no longer a budget for how long an Action
may run — it bounds only how long a dead attempt's claim is believed.
`DEFAULT_INVOCATION_LEASE_MS` is ten seconds for that reason, and its comment
carries the arithmetic: renewal runs at a third of the lease, so two renewals may
be missed before a claim is presumed dead.

**Actions receive a provider-safe identity.** `ctx.execution.idempotencyKey` is
an opaque SHA-256 identity scoped to the principal, action and `requestKey`. It
stays the same across retries and may be passed to a payment, mail or other
external adapter. `ctx.execution.attemptId` changes on takeover and belongs in
diagnostics; using it as the external key would make every retry look new.

## 8i. The commit boundary

By default an invocation runs inside one transaction (see "An invocation is not a transaction" for the opt-out). The action's writes, the versions
they produce, and the projection intent they justify commit together or not at
all — and only after that commit does anything get delivered.

This was not true until recently, and the gap is worth understanding because it
was invisible from the outside. Tracked stores write through to the database as
the action runs; the ChangeSet only records what to _tell people_ afterwards. So
an action that wrote and then threw left canonical state changed and published
nothing:

```
action writes  ✓   the row changed
action throws  ✗   ChangeSet discarded, nothing published
```

A read then returned one answer while every subscriber held another, and only an
unrelated later mutation reconciled them. "Commit-safe projection" was a claim
about _ordering_, not atomicity.

`createRuntime({ transactions })` takes a `TransactionRunner`: the runtime hands
it the whole invocation, it hands back an opaque handle, and the plugin's store
factory receives that handle so its writes are scoped to the transaction.
`createMemoryTransactionRunner` gives the same semantics over in-memory state by
snapshotting and restoring, so the reference app is honest too. Without a runner
the runtime says so once at construction rather than letting it be discovered.

Two consequences worth naming:

**Delivery happens after the commit, never inside it.** Publishing something a
transaction then rolls back is the exact failure the boundary exists to prevent.

**A rollback fixes the server, not the clients.** Three ways a client ends up
believing something the server has since discarded: `on-commit` published as the
mutations landed and they were rolled back; a write committed and something
after it failed, so the caller was told "failed" while the row stands; or there
is no transaction runner and the writes simply stayed.

In none of those can a client work out what is true, and guessing is worse than
asking. So a failed **mutation** publishes `resource.invalidated` for everything
it touched — to the _topics_, so every open window repairs itself rather than
only the caller — and hands the same refs back on the error for a caller that is
watching nothing. A failed **read** publishes nothing: it changed nothing, and
the error is the whole answer.

`resource.invalidated` is deliberately not `resource.deleted`. The row is
probably alive; asserting otherwise would make every later update look like a
resurrection and be refused.

**Invalidated does not mean gone.** The client keeps the value and flags it. A
tombstone would be a lie, and dropping it would send whatever renders it back to
a loading state — losing correct-a-moment-ago data to show a spinner makes the
app feel worse for being more correct. So readers show what they have, ask again
behind it, and the next canonical value clears the flag. `useCollection` reports
that as `isRefreshing`, distinct from `isLoading`: a blank slate deserves a
skeleton, a refresh deserves at most a quiet indicator.

**Work that must survive a failure needs its own transition.** The Todo app
records a failed run through a nested `todos.fail` invocation rather than
writing the status inline, for the same reason `todos.start` exists: an inline
write rolls back with the thing it was describing.

## 9. Hosting

`createPraxem` assembles a runtime, and a host mounts what it returns:

```ts
export const praxem = createPraxem({
  app,
  storage: redis(process.env.REDIS_URL ?? null),
  jobs: todoJobs(),
  principal: principalFor,
  prefix: '/api',
})
```

It owns what every host would otherwise write by hand, including the parts that
are easy to get subtly wrong. The job queue is a factory taking the runtime it
dispatches into, so the cycle between them is closed inside rather than by a
mutable reference and a non-null assertion in application code. The projection
retry loop is started — and stopped by `close()` — which is what makes the
outbox a guarantee rather than an intention, since nothing else drains a
delivery that failed. The runtime is cached on `globalThis`, so a dev server's
module reload does not orphan an in-memory backplane and leave browsers
subscribed to a runtime nothing publishes to. And a missing `storage` or
`principal` warns once, rather than quietly making every caller `orgId:
'default'`.

`storage` is four ports under one name — backplane, thread log, outbox,
idempotency — because no sane application makes half of them durable: a Redis
thread log with an in-memory outbox loses exactly the deliveries the outbox
exists to survive.

Three portable seams underneath, which is what makes the framework
host-agnostic:

- `createRouteHandlers(runtime, { prefix })` — `{ GET, POST, handler }`, each taking a web `Request` and returning a `Response`. Mounted by the host, in the host's own way:

```ts
// TanStack Start — src/routes/api.$.tsx
export const Route = createFileRoute('/api/$')({
  server: { handlers: { GET: ({ request }) => praxem.GET(request), POST: ... } },
})

// Next — app/api/[...praxem]/route.ts
export const { GET, POST } = praxem

// Hono
app.all('/api/*', (c) => praxem.handler(c.req.raw))

// Express or Nest
app.use('/api', createNodeMiddleware(praxem.handler, { prefix: '/api' }))
```

`GET`/`POST` accept either a `Request` or `{ request }`, because hosts disagree about which they hand a route and a wrapper for that is noise. `createHttpHandler` is still there underneath for hosts that route by pattern rather than method.

- `attachNodeSockets(praxem)` — exposes both `attach(server)` and `handleUpgrade(req, socket, head)`, so it can either own a server or share one it does not control. It takes the assembled runtime rather than its pieces, which is what keeps the two doors agreeing about who is asking: the principal resolver is the one the HTTP surface uses. Supplying them separately is how they diverged, and the symptom was a header that made a caller anonymous over HTTP and was silently ignored over the socket.
- `Session` — all socket logic, no socket. The adapter supplies `send`.

The reference app mounts HTTP as an ordinary server route (`src/routes/api.$.tsx`). Its Vite plugin now does one thing only — the WebSocket upgrade — because that is the one part a route file cannot do: an upgrade is negotiated on the server object before any router sees the request.

`@praxem/node-ws` also exports `toWebRequest`, `sendWebResponse` and `createNodeMiddleware`, so a host built on Express, Connect, Nest or Fastify converts at the edge instead of hand-rolling the same three details — a stripped mount path, array headers, and a body that has to be consumed before the request is built.

> **Trap, learned the hard way.** TanStack Start reserves `src/client.ts` and `src/server.ts` as its own entry points. A file at `src/client.ts` gets imported _instead of_ Start's hydration entry — every module loads, no error appears, and React never mounts. The Praxem client lives at `src/praxem/client.ts` for that reason.

---

## 10. Invariants, and where they are enforced

| Invariant                                        | Enforced at                                                             |
| ------------------------------------------------ | ----------------------------------------------------------------------- |
| An action returns a result, never a continuation | the `Action` type has no continuation to return                         |
| An action never sees transport                   | `RuntimeEnv` (`context.ts:31`) contains no socket, request, or response |
| Using an uncomposed facility is a compile error  | `ActionFactory` binding + `context.test-d.ts`                           |
| The same action works inside or outside a thread | `nullThreadWriter` (`thread.ts:66`)                                     |
| Part payloads are valid on the wire              | server: `runtime.ts:249`; client: `client.ts:274`                       |
| Input is valid before domain code runs           | `runtime.ts` step 6                                                     |
| One canonical entity per identity                | `NormalizedCache.entities`                                              |
| Replay cannot duplicate                          | cursor guard, `thread-state.ts:33`                                      |
| Ten subscribers, one join                        | `TopicManager` refcount (`transport.ts:169`)                            |
| The runtime never imports an inference stack     | `grep -r "openai\|anthropic\|ai-sdk" packages/` returns nothing         |

---

## 11. What is missing, in one place

Not a wishlist — these are the specific things that make current behaviour wrong or unsafe, each already argued in `docs/ideas/`:

1. **Durability is in-memory.** The outbox and idempotency store are interfaces with memory implementations: delivery is retryable within a process, not across a restart. Redis makes them real, and the interfaces exist so that changes no caller.
2. **Versions are per-entity only.** There is no snapshot cursor, so the HTTP-read-then-join handoff still has a gap where a mutation between the read and the join is missed.
3. **Authorization.** `topic.join` checks nothing; `Principal` is a stub and nothing consults it.
4. **Schema versioning.** A suspended thread plus a deploy makes a log that fails on replay.
5. **Discovery.** `defineResource` is identity plus schema — no `list`, `search`, `resolve`, or cursor.
6. **Plugin id uniqueness**, and reserved-name checks once the client becomes an SDK surface.
7. **The AI-facing surface.** No tool exposure, no approval flow. Deliberately unbuilt: the tool shape must not be invented before a real agent is on the other end, since Vercel AI SDK and Mastra both take schema objects rather than JSON Schema, and guessing a format would put a vendor's shape inside a framework that does not own inference.

---

## 12. How to poke at it

```bash
pnpm build && pnpm typecheck && pnpm test    # 17 tasks, 22 unit tests
pnpm --filter todo-start dev                 # http://localhost:3010
```

Two windows on the list page will show you §5 and §6 working. To see the type spine defend itself, break something on purpose:

```bash
# collapse the composed context and watch context.test-d.ts go red
# packages/core/src/context.ts — change the return to ContextProvider<object>
pnpm --filter @praxem/core typecheck
```

The protocol-level flow — create, execute, disconnect mid-run, replay from cursor, second observer — is scripted end to end and is the fastest way to see every subsystem interact at once.
