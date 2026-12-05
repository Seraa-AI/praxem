# Praxem Plugin Registry and Versioning

Review notes on `definePlugin` / `defineApp`, taken while the registry is still small enough to change freely. These concern the app graph itself: what names it guarantees, what it refuses, and what happens to a persisted log when the code that wrote it has moved on.

> **The registry is the one part of Praxem that every other subsystem trusts. Its names reach the wire, its schemas validate replayed history, and its plugin ids will key configuration that does not exist yet.**

## 1. Plugin ids are never checked for uniqueness

`defineApp` rejects duplicate action ids, resource types, part names, and topic names. It never checks `plugin.id`.

Two plugins declaring `id: 'todos'` with disjoint keys are accepted silently and merge into one namespace.

The immediate consequences are narrower than they first appear, and worth stating precisely so the fix is made for the right reason:

- **Not** a wrong-store dispatch. `pluginOf` is keyed by action id, and each action still resolves to the plugin that declared it, so `todos.create` from plugin A and `todos.archive` from plugin B each get their own store.
- **Bad diagnostics today.** Overlapping keys surface as `Duplicate part name: todos.progress`, which sends the author looking at parts instead of at two plugins sharing an id.
- **A real bug the moment anything is keyed by plugin id.** Per-plugin version (§4), capability declarations, migration tables, and configuration are all keyed that way, and every one of them becomes last-write-wins. Section 4 introduces exactly such a registry.

Add the guard now, while it costs one `Set`:

```ts
const seen = new Set<string>()
for (const plugin of definition.plugins) {
  if (seen.has(plugin.id)) throw new Error(`Duplicate plugin id: ${plugin.id}`)
  seen.add(plugin.id)
}
```

## 2. The naming rule should be stated, not inferred

Current behavior:

| Declaration | Registered as    | Namespaced |
| ----------- | ---------------- | ---------- |
| action      | `todos.create`   | yes        |
| part        | `todos.progress` | yes        |
| resource    | `todo`           | no         |
| topic       | `active`         | no         |

This looks inconsistent, and half of it is deliberate. The coherent rule underneath is:

> **Identity and routing names are global and must be globally unique. Behavior names are namespaced by their plugin.**

A resource type is global because it is an identity other plugins refer to (`{ type: 'todo', id }`), it keys the client's normalized cache, and it appears in automatic identity topics. Namespacing it would make cross-plugin references depend on which plugin happened to declare the resource.

Topics belong to that same global routing space — they share it with automatic identity topics — so a bare key is defensible. What is not defensible is that it is undocumented and unguarded. A plugin author writing `topics: { active }` gets a global topic named `active` with no warning, and nothing stops a custom topic from shadowing an identity topic.

Recommended:

- state the rule in `definePlugin`'s doc comment;
- reserve the prefixes the runtime's default scheme owns (`thread/`, `resource/`, `collection/`) and reject custom topics that collide;
- keep resource types and topic names bare, and say why.

If the reserved-prefix rule proves awkward, namespacing topics is the fallback — but the rule should be chosen, not inherited from an oversight.

## 3. Threads have no registry slot

`PluginDefinition` carries `resources`, `parts`, `topics`, and `actions`. It has no `threads`, even though a thread is meant to be the durable interaction surface — the primitive the whole positioning rests on.

Today a thread exists only as a runtime id with no declaration behind it. Anything a real thread needs — a `run()` handler, a subject reference, the subset of parts it may write, who may view or participate (see the auth note) — has nowhere to live.

Two coherent answers:

**A. Threads are a fifth registry record.**

```ts
definePlugin({
  id: 'todos',
  threads: {
    execution: defineThread({
      subject: 'todo',
      parts: [todoParts.progress, todoParts.result],
      run: executeTodo,
    }),
  },
})
```

Thread names reach the wire on subscribe, so they follow the identity/routing rule from §2 and need the same collision handling as topics.

**B. A thread is a resource plus a conventionally named action.** Legitimate, and cheaper — but then the convention must be written down, because the file currently reads as if the central primitive was forgotten.

Preference is A, on the grounds that authorization and part-subset declarations need a home, and a convention gives them nowhere to be checked.

## 4. Nothing versions a schema, and suspended runs make that urgent

This is the item to fix before anything writes a log that outlives a deploy.

An approval gate parks a durable thread for hours or days. Deploy inside that window with a changed `todos.approval` shape, and the resume replays a log whose parts no longer validate against the registry. The failure mode is the bad kind:

- it happens during replay, not at the call site;
- in a background worker, on a thread nobody is watching;
- possibly after an irreversible external effect has already been committed;
- and the log is now poison — every subsequent resume fails the same way.

`runners.md` already establishes that action and context versions must be checked before a queued invocation executes. This extends the same requirement to **part schemas in a persisted thread log**, which nothing currently covers.

Shape to aim at:

```ts
definePlugin({
  id: 'todos',
  version: 3,
  parts: {
    approval: definePart({
      schema: ApprovalV3,
      since: 1,
      migrate: { 1: v1ToV3, 2: v2ToV3 },
    }),
  },
})
```

The replay path then needs an explicit, documented answer for each case:

| Situation                                      | Answer                                                                     |
| ---------------------------------------------- | -------------------------------------------------------------------------- |
| Log written by a known older version           | Migrate forward through the declared chain.                                |
| Log version newer than the running code        | Refuse to resume; a rolled-back deploy must not reinterpret newer data.    |
| No migration declared for a version in the log | Fail the resume loudly, at claim time, before any effect runs.             |
| Part no longer declared at all                 | Retain as an opaque rendered-as-unknown part; never drop history silently. |

Persisted-log systems converge on this without exception. Doing it before the log holds production data is nearly free; doing it afterwards is a migration project with someone's parked approval inside it.

## 5. `_types` is a phantom field that reads as a real one

`App._types` is declared non-optional, never populated, and delivered by a cast on the returned object literal. The technique is fine and the alternative is worse. The hazard is that it is indistinguishable from a real field at the call site, so someone will eventually read `app._types.actions` at runtime and get `undefined`.

Either brand it so misuse cannot compile:

```ts
readonly _types: AppTypes<Plugins> & { readonly __phantom: unique symbol }
```

or mark it loudly as type-only at the declaration. Branding is preferable; a comment relies on the reader having read it.

## 6. Duplicate resource types are a runtime error but a type-level merge

`AppResources` intersects colliding keys through `UnionToIntersection` rather than rejecting them, so two plugins declaring `todo` typecheck cleanly and throw at boot.

Boot-time failure is acceptable. The cost is the error a genuine mismatch produces: a wall of intersected generics rather than a sentence. A `DetectDuplicates<Plugins>` conditional resolving to a branded error type would land the failure at `defineApp` with something readable:

```ts
type Duplicate<Name extends string> = { __praxemError: `Duplicate resource type: ${Name}` }
```

Same treatment applies to duplicate part and topic names once §2 and §3 settle their namespaces.

## 7. Put a type-check performance budget in CI

`UnionToIntersection` over a mapped tuple with template-literal key remapping is among the more expensive patterns in the language. At three plugins it is free. At twenty plugins with thirty actions each, editor completion in a consuming app can degrade — and it degrades gradually, so it gets reported as a feeling rather than a regression.

Add a synthetic twenty-plugin app to the repo and check `tsc --extendedDiagnostics` against a budget in CI. That converts a slow drift into a failing build, and gives a concrete number to defend when the inference gets more elaborate.

This matters more here than in most codebases: `actionsWith` and the per-arity `composeActionContext` overloads already exist because inference was fragile, and every fix in that area adds work for the checker.

## Suggested order

1. Plugin id guard, and the naming rule from §2 written down. Minutes.
2. Schema and plugin versioning, before any durable log accumulates history. Blocking for approvals and suspended runs.
3. Threads registry slot, once §2's naming rule exists to follow.
4. Phantom branding, duplicate-detection error types, CI type budget. Cheap, do them while touching the file.

## Open questions

- Does `version` belong to the plugin, to each part, or to both? A part that never changes should not be forced to move with its plugin.
- Are migrations pure functions of one part payload, or can a migration need the whole message for context?
- Do resource schemas need the same versioning as parts? A resource snapshot is re-read from canonical state on replay, so it may not — worth confirming rather than assuming.
- When a thread's declared part subset changes between versions, is that a plugin version bump, a thread version bump, or both?
- Should the reserved topic prefixes be fixed by the runtime, or derived from whatever `TopicScheme` the app supplied?
