# What a resource is, and what the cache will accept

Status: research note, not a decision.

> **A resource schema is a projection contract — what may reach a client — not a
> table definition. The store's job is to be a total function from row to
> resource.**

That sentence resolves three separate confusions, and none of them are currently
written down. The question that prompted it was "how do we ensure the schema and
the database agree", and the answer is that they should not: the row is wider on
purpose, and the interesting guarantee is a different one.

## Two relationships, only one of them enforced

| Relationship      | What must hold                                              | Enforced by |
| ----------------- | ----------------------------------------------------------- | ----------- |
| row → resource    | The store narrows. A row may be wider, never narrower       | **Nothing** |
| resource → client | A projection is a complete resource, validated at both ends | Both ends   |

The second is solid. `Runtime.envelopesFrom` lifts declared resources out of an
action's output, the client validates each against its schema before it reaches
the cache, and `cache.ts` holds at most one canonical snapshot per identity that
only a strictly newer version may replace. No field-level merge, by decision.

The first is convention. `PluginDefinition` carries `Stores` and `Resources` as
independent type parameters:

```ts
export interface PluginDefinition<Id, Stores, Resources, …> {
  store?: StoreFactory<Stores>
  resources?: Resources
}
```

Nothing relates `ResourceStore<T>`'s `T` to the resource's `schema`. They agree
in the reference app because one developer imported `Todo` into both files. A
store returning eight fields against a schema declaring ten compiles, ships, and
fails on the client at validation — naming a type rather than the store that
produced it.

## The row is meant to be wider

This is the part worth being explicit about, because a design that treats the
resource as the table forces a bad choice.

A row carries things a client must never see and often must never know exist:
embeddings, provider ids, lock tokens, soft-delete flags, a moderation score, the
column somebody added last week. If the resource _is_ the table, those either
leak or the schema fights the database.

So the store narrows, always, in one direction. That makes "does the schema match
the database" the wrong question and "is the store total over the resource" the
right one — and the second is a type-level property that a compiler can hold.

## What "partial" means, and the rule that follows

Partial relative to the _table_ is normal and expected. Partial relative to the
_resource schema_ is a bug, and the client already treats it as one: validation
fails, the payload is reported and dropped, and the cache keeps whatever it had.

Which gives one rule, and it is already the behaviour:

> **`returns` is a promise that these are complete resources. Do not make the
> promise for a summary.**

`envelopesFrom` extracts only what `returns` names. Undeclared output still
reaches the caller — it simply never enters the cache under a real identity,
where a narrower copy would poison the canonical one. So a list that wants
`{ id, title, status }` for size either declares nothing and stays raw data, or
is a different resource type with its own schema and identity.

Today an application discovers this rule by hitting a validation error on the
client. Saying it out loud is most of what making it understandable requires.

## The three holes, in the order they will bite

### 1. `returns` is unvalidated against the resource it names

```ts
list: action({
  returns: 'todo',
  output: z.array(TodoSummarySchema), // id, title, status — and nothing else
})
```

Legal today. The envelopes reach the client, fail `TodoSchema`, are dropped, and
the list renders from the raw response while the cache stays empty — so a later
`useResource` on any of those ids misses, and nothing explains why except a
console report naming a type.

The mismatch is detectable where it is made. Three answers, and they compose:

- **Tie the generics.** `definePlugin` requires a store keyed `todos` to return
  something assignable to the `todo` resource's inferred type. Wrong shape becomes
  a compile error naming both sides.
- **A development assertion on the first offending response**, naming the action:
  _`todos.list` declared `returns: 'todo'` but its output is not a complete Todo —
  omit `returns` for a summary._
- **Reject at boot**, if a portable way to compare two Standard Schemas ever
  exists. Strictest, and currently not expressible.

### 2. Nested entities are not normalized

`returns: { todo: 'todo', children: 'todo' }` extracts _named properties_, one
level deep. A `Todo` that contains `author: User` writes the Todo with an
embedded user object: the user never lands under its own identity, and a later
`User` projection cannot update the copy inside the Todo. It goes stale silently
and forever.

The reference app avoids this only by having one resource type. It becomes real
the moment anything references anything.

Two coherent answers:

- **Forbid nesting.** A resource references another by `ResourceRef`, and the
  client resolves it through the cache — which is exactly what a `resource` part
  in a thread already does, and what makes those references live.
- **Declare the paths.** `returns` grows a syntax for nested identities, and the
  runtime lifts them into their own envelopes.

The first is smaller and consistent with what threads already do. The second is
what an application will ask for the first time a list of posts wants its authors
in one round trip.

### 3. Relations are collections of refs, and that is all

There is no relational modelling in the cache, deliberately. A relation is a
named collection of entity keys — `todos.children:todo_1` — and collections never
own data. Membership invalidates and refetches; it is not derived from a query
engine.

That is a real position rather than a gap, and it is worth stating next to the
other two so nobody goes looking for a join. What it costs: every relation an
application wants is a collection somebody has to name and invalidate, and
`collections(entity)` on the store is where that lives.

## Pressure tests

1. A store returning fewer fields than its resource schema is a compile error,
   not a client-side validation failure.
2. An action returning a summary and declaring no `returns` caches nothing and
   still returns its data to the caller.
3. An action declaring `returns` for a shape that is not a complete resource
   fails with an error naming the action.
4. A resource containing another entity either refuses to compile or lands both
   under their own identities — never one embedded inside the other.
5. A resource referenced by `ResourceRef` renders from the cache and updates when
   the referenced record changes, including from a mutation nothing in the view
   caused.
6. A row with columns absent from the resource schema round-trips through the
   store without those columns ever reaching a client.

## Why this matters more than it looks

The cache's small size and its correctness come from one invariant: a projection
is a complete resource, and only a newer version replaces it. Everything else —
no merge, no CRDT, no query engine — follows from that.

An unvalidated `returns` is the one place an application can violate the
invariant without being told, and a nested entity is the one place the runtime
violates it on the application's behalf. Both are cheap to close now and
expensive to discover in a product whose author believed the cache was live.
