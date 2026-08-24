# Action-object invocation migration

Status: migration plan; phase one is implemented.

## Goal

Plugin code should invoke declared domain capabilities rather than reconstructing their registry names:

```ts
const started = await ctx.invoke(start, input);
```

The eventual namespaced form may be:

```ts
const started = await ctx.invoke(actions.start, input);
```

In both forms, TypeScript infers the child input and output from the Action declaration. Strings remain appropriate at dynamic boundaries such as decoded protocol commands, persisted jobs, and external HTTP routes.

## Why migrate incrementally?

The current runtime and stored protocols use Action IDs. Removing strings in one release would unnecessarily couple a developer-facing type improvement to protocol and persistence migrations.

Action objects already receive immutable IDs during plugin construction. The runtime can therefore normalize:

```ts
Action object → registered action.id → existing invocation path
```

This preserves one execution model while improving the plugin API.

## Phase 1: compatible overload

Support both forms:

```ts
ctx.invoke(action, input)
ctx.invoke("plugin.action", input)
```

The Action-object overload infers:

```ts
ActionInputOf<typeof action>
ActionOutputOf<typeof action>
```

An Action without a registered ID fails before dispatch. Input parsing, middleware, authorization, context resolution, transaction behavior, output parsing, projection, and tracing continue through the existing runtime path.

This phase is implemented.

## Phase 2: migrate local child Actions

Bind Actions before defining orchestrators:

```ts
actions: (action) => {
  const start = action({ /* ... */ });
  const finish = action({ /* ... */ });

  const execute = action({
    async execute(input, ctx) {
      const started = await ctx.invoke(start, input);
      return ctx.invoke(finish, {
        todo: input.todo,
        summary: "Done",
      });
    },
  });

  return { start, finish, execute };
}
```

This removes casts and repeated IDs without requiring a new plugin API. Todo V2 and the existing Todo lifecycle transitions have been migrated this way.

## Phase 3: solve typed self and namespace references

Recursive orchestration still needs to refer to the Action currently being constructed. A naive object initializer creates a TypeScript inference cycle:

```ts
const actions = {
  execute: action({
    execute(input, ctx) {
      return ctx.invoke(actions.execute, input);
    },
  }),
};
```

Before adding an API, test these approaches:

1. a two-phase typed Action group;
2. a typed lazy Action reference resolved during plugin registration;
3. separating recursive orchestration into a named helper after Action construction;
4. determining whether recursive self-invocation should instead be a Workflow concern.

The chosen API must not require duplicated input/output types, mutable public Action objects, or unsafe casts. Until then, a recursive self-call may remain a string compatibility boundary.

## Phase 4: cross-plugin Action references

Plugins may need capabilities exported by another plugin. Prefer explicit typed dependencies rather than global registry lookup:

```ts
createBillingPlugin({
  createMatter: matters.actions.create,
});
```

Then:

```ts
await ctx.invoke(createMatter, input);
```

App construction must verify that the supplied Action is registered in the same app graph. The runtime should reject objects whose ID happens to match but whose registered identity differs.

## Phase 5: narrow string invocation

After plugin migration, strings remain supported for:

- protocol command frames;
- persisted Invocation records and queue payloads;
- HTTP action routing;
- configuration and interoperability boundaries.

Direct strings in plugin domain code should receive a development warning or lint rule before any type-level deprecation. Runtime string support should not be removed while persisted records contain Action IDs.

## Safety requirements

Action-object invocation must preserve:

- input validation;
- output validation;
- middleware and authorization;
- causal context inheritance;
- new child invocation identity;
- cancellation propagation;
- transaction and projection behavior;
- tracing and error classification.

Passing an Action object must never call its `execute` function directly. It resolves through Noda's invocation runtime exactly like an Action ID.

## Acceptance tests

- Correct child input compiles; incorrect input fails type checking.
- Child output is inferred without a cast.
- Registered Action objects resolve through the normal runtime.
- Unregistered Action objects are rejected.
- String invocation remains compatible.
- Nested principal, cancellation, Thread, parent trace, middleware, and authorization behavior is unchanged.
- A forged Action object cannot bypass the app registry.
- Cross-plugin references fail app construction when their dependency is absent.
- Recursive invocation has a typed solution before plugin strings are deprecated.

## Migration rule

Use Action objects inside trusted application and plugin code. Use Action IDs at serialized or untrusted boundaries.

That retains Action identity as a durable protocol concept without forcing domain authors to write or cast string-based calls.

