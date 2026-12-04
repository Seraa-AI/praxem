# Plugin Anatomy and Progressive Disclosure

A response to the concept-count problem: Praxem currently asks a newcomer to learn resources, actions, parts, topics, contexts, threads, projections, runners, collections, and session bindings before the first line makes sense. That is the adoption tax the strategy note identifies.

> **Praxem should have one primary concept developers learn deeply — the plugin. Everything else lives inside that anatomy rather than beside it as an equal top-level idea.**

Instead of ten framework concepts, one:

```text
A plugin describes:
  what exists
  what can be done
  what can be rendered
  what can be observed
  what execution needs
```

```ts
definePlugin({
  id: 'todos',
  resources: {...},
  actions: {...},
  parts: {...},
  topics: {...},
  context: ...,
})
```

That is the framework. Everything else is runtime behavior derived from those declarations.

## The five questions

### 1. What does this plugin own?

```ts
resources: { todo: defineResource(...) }
```

Buys identity, schema, cache normalization, a default resource topic, and projection behavior. None of it separately configured.

### 2. What can this plugin do?

```ts
actions: { create: defineAction(...) }
```

Buys typed invocation, input/output validation, the execution lifecycle, background compatibility, change tracking, errors, and projection after commit.

### 3. What can this plugin show?

```ts
parts: { progress: definePart(...) }
```

Buys thread streaming, wire validation, client type inference, and renderer typing.

### 4. What can clients observe?

Usually nothing explicit — a resource automatically gets `resource/todo/{id}`. Custom topics are for unusual live scopes only, which makes topics an advanced concept rather than day-one knowledge.

### 5. What does execution need?

```ts
context: ...
```

Gives actions the store, principal, thread, inference library, connections — without turning dependencies into framework metadata.

## The beginner plugin should be tiny

Someone should be able to start here:

```ts
export const todos = definePlugin({
  id: 'todos',

  resources: {
    todo: defineResource({ schema: TodoSchema, key: 'id' }),
  },

  actions: {
    create: defineAction({
      input: CreateTodoInput,
      async execute(input, ctx) {
        return ctx.store.todos.create(input)
      },
    }),

    delete: defineAction({
      input: DeleteTodoInput,
      async execute(input, ctx) {
        await ctx.store.todos.delete(input.id)
        return { deleted: true }
      },
    }),
  },
})
```

and get a typed client, resource identity, runtime validation, realtime projection, normalized cache updates, background compatibility, resource versioning, and error lifecycle without naming any of them.

The framework becomes compelling not because every subsystem is simple internally, but because **the developer does not have to understand those subsystems to benefit from them.**

## Progressive disclosure

GraphQL is learnable as query and mutation first; fragments, directives, interfaces, and cache policies come later. Praxem should stage the same way.

| Level | Learn                                                                                         | When                  |
| ----- | --------------------------------------------------------------------------------------------- | --------------------- |
| 1     | Plugin, Resource, Action                                                                      | ordinary applications |
| 2     | Thread, Part                                                                                  | AI interaction        |
| 3     | Topic, Context provider, Runner, Collection                                                   | as needed             |
| 4     | Custom projections, session binding, store adapters, distributed runners, protocol extensions | advanced runtime work |

If a developer must understand Level 4 before creating a Todo, the design has failed.

Threads should not be day-one knowledge either. `client.todos.create(...)` is enough to build with; `client.thread(id)` is what you learn when you want AI-driven work. The introductory story is:

> A Praxem application is made of plugins. A plugin owns resources and actions.

Full stop. Then: actions can participate in threads, publish typed parts, run in the background, and synchronize resources automatically. Those are capabilities, not additional architecture the beginner assembles.

## Convention should remove most configuration

```ts
resources: {
  todo: defineResource(TodoSchema)
}
```

should infer type from the plugin key, `id` as the key field, the default resource topic, cache identity, and snapshot projection — unless overridden. Likewise `actions: { create }` becomes `todos.create` without the author typing a namespaced string anywhere.

## The client should feel like the plugin became an SDK

```ts
const app = defineApp({ plugins: [todos] })

client.todos.create(...)
client.todos.delete(...)
```

not `client.invoke('todos.create', ...)`. The low-level primitive still exists; it is not the normal experience.

## Documentation centerpiece

```text
┌──────────────────────────────────────────────┐
│                   Plugin                     │
│                                              │
│   Resources          Actions                 │
│   what exists        what can happen         │
│                                              │
│   Parts              Context                 │
│   what renders       what execution needs    │
│                                              │
│   Topics (optional) — custom live scopes     │
└──────────────────────────────────────────────┘
                      │
                      ▼
                    Praxem
                      │
          ┌───────────┼───────────┐
          ▼           ▼           ▼
        Server      Client      Worker
```

> **Declare the plugin. Praxem derives the runtime.**

## The test

Ask of every new feature:

> **Does the plugin author have to understand this?**

If no, hide it behind the runtime. Transactional outbox, projection retries, WebSocket multiplexing, resource versions, cache reconciliation, worker leases, cursor replay — all necessary concepts for Praxem's maintainers, none of them concepts for Praxem's users.

The complexity is not a problem if it is complexity the framework absorbs rather than complexity the framework exposes. The plugin is the compression boundary for the whole system.

---

## Review commentary

### The beginner example does not compile today, and making it compile is the work

**Landed 2026-08-23.** A plugin's stores are base context, and actions are
defined through a factory that already knows them (`actions: (action) => ({...})`,
with `action.with(provider)` for extras). The example below now compiles as
written. What follows is the reasoning that produced it.

The sample above calls `ctx.store.todos.create(input)` from an action that declares no context. Today that fails: `store` reaches an action only through `actionsWith(storeContext<TodoStore>())`, so the real Todo plugin opens with

```ts
const readWrite = actionsWith(storeContext<{ todos: TodoStore }>())
```

which is pure ceremony — the plugin already declared its store in `definePlugin`, and the action is asking for it a second time in a different vocabulary.

This also contradicts the level table: `context` sits at Level 3, but no Level 1 action can touch its own data without it.

An unplanned benefit of the split, noticed once it was in use: `.with()` turns
"what does this action need beyond the database?" into a question the author has
to answer explicitly, at the point of definition. A single `ctx` grab-bag never
asks it.

The fix follows from the note's own logic. **A plugin's own stores belong in base context, typed from its store factory.** Composition then means what the level table says it means: extra facilities — a thread to narrate into, whatever inference the app injected, a session port — not the plugin's own data.

This is the single largest lever on the concept count. It removes `storeContext`, `actionsWith`, and `composeActionContext` from every Level 1 plugin, and it makes the beginner example real rather than aspirational.

### `client.todos.create()` is close, and it needs a reserved-word rule

The nesting is a type-level split of the flat `${pluginId}.${key}` map plus a nested Proxy — small, and it would improve the demo immediately.

The catch is collision. The client already exposes `cache`, `status`, `actions`, `connect`, `normalize`, `resource`, `collection`, and `thread`. A plugin with `id: 'cache'` would shadow one of them, silently. So this feature adds a second requirement to the plugin-id guard in the registry note: ids must be unique **and** must not collide with the client's own surface. Worth deciding now whether plugin ids live in the same namespace as client methods, or whether the SDK view is nested one level deeper (`client.plugins.todos.create`) to keep the namespaces apart. The first reads better; the second cannot collide.

### The test needs one exception, or the versioning work reads as a violation

"Does the plugin author have to understand this?" would delete `version: 3` and `migrate: { 1: v1ToV3 }` from the registry note — and those cannot be hidden, because only the author knows what an old payload meant.

The honest form of the rule is: **the author pays only when they change a persisted shape, and nothing before that.** A plugin that never evolves a part schema never types the word `version`. That keeps the test intact for the ninety percent while admitting the one place where the framework genuinely cannot absorb the complexity on the author's behalf.
