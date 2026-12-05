# Praxem Resource Persistence and Database Schema

Plugin authors should define resource structure once. Application developers should use their ORM's normal database and migration workflow. Praxem should derive integration artifacts and refuse to run against an incompatible deployed schema.

> **A Resource defines logical data and default persistence intent. The selected ORM owns migrations. Praxem verifies that the deployed database matches the installed plugin set.**

## The experience should feel ordinary

With Drizzle:

```ts
const app = defineApp({
  plugins: [
    todosPlugin({
      store: drizzleStore(db),
    }),
  ],
})
```

```bash
praxem db generate
drizzle-kit migrate
```

With Prisma:

```ts
const app = defineApp({
  plugins: [
    todosPlugin({
      store: prismaStore(prisma),
    }),
  ],
})
```

```bash
praxem db generate
prisma migrate dev
```

The common path should not require application developers to duplicate fields:

```ts
// Avoid requiring this for every Resource.
mapping: {
  id: "id",
  title: "title",
  status: "status",
},
compatibility: {
  migration: "todos_0003",
}
```

Field mappings and migration identities should be derived or generated wherever possible.

## A Resource needs more than a Zod schema

Zod describes runtime values well, but it does not fully express persistence intent:

- primary keys;
- unique constraints;
- indexes;
- foreign keys;
- generated values;
- database defaults;
- optimistic version columns;
- relationships;
- optional input versus nullable storage; or
- schema evolution.

Praxem should define a small logical Resource model:

```ts
export const Todo = defineResource({
  id: 'todo',
  version: 1,

  fields: {
    id: stringField().id(),
    title: stringField(),
    status: enumField(['pending', 'completed', 'failed']),
    summary: stringField().nullable(),
    version: integerField().version(),
    createdAt: datetimeField().defaultNow(),
    updatedAt: datetimeField().defaultNow().updatedAt(),
  },

  indexes: [index(['status'])],
})
```

Praxem can derive:

```text
runtime validation schema
TypeScript Resource type
client Resource type
persistence requirements
default Drizzle table declaration
default Prisma model fragment
migration diff input
schema compatibility fingerprint
```

The Resource may still expose familiar validation artifacts:

```ts
Todo.schema
Todo.inputSchema
Todo.type
```

Validation becomes one output of the complete Resource definition rather than an incomplete substitute for database structure.

## Ownership boundaries

```text
Plugin author
→ defines logical Resource structure and persistence intent

Praxem ORM integration
→ derives ORM-specific schema artifacts

ORM
→ generates and applies physical migrations

Application developer
→ chooses the database and reviews familiar migrations

Praxem runtime
→ verifies compatibility before accepting work
```

Praxem should not introduce a competing general-purpose migration engine over tables already managed by Prisma or Drizzle.

## Drizzle integration

Praxem can expose ordinary Drizzle table objects derived from installed plugin Resources:

```ts
import { drizzleSchema } from '@praxem/drizzle'

export const schema = drizzleSchema({
  plugins: [todosPlugin],
})
```

The result behaves like familiar Drizzle exports:

```ts
schema.todos
schema.praxemInvocations
schema.praxemProjectionOutbox
```

Application setup remains recognizable:

```ts
const db = drizzle(connection, { schema })

export const app = defineApp({
  plugins: [
    todosPlugin({
      store: drizzleStore(db),
    }),
  ],
})
```

The developer uses Drizzle's migration workflow:

```bash
drizzle-kit generate
drizzle-kit migrate
```

Because Drizzle table declarations exist in TypeScript, the adapter can statically check keys, column types, nullability, and required version fields. This proves only that the code declarations agree; it cannot prove that the generated migration was applied to the deployed database.

## Prisma integration

The equivalent Prisma workflow should use generated schema material:

```bash
praxem prisma generate
prisma migrate dev
```

Praxem generates a model fragment from installed Resources:

```prisma
model Todo {
  id        String   @id
  title     String
  status    String
  summary   String?
  version   Int
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  @@index([status])
}
```

Generated and hand-written schema material should remain distinguishable:

```text
prisma/
  app.prisma
  generated/
    praxem.prisma
```

The exact composition mechanism belongs to the Prisma adapter. Praxem should not repeatedly rewrite arbitrary hand-authored schema files. Prisma remains responsible for calculating and applying the physical migration.

## Existing databases use an escape hatch

New applications should need no mapping:

```ts
todosPlugin({
  store: drizzleStore(db),
})
```

A legacy database may require explicit binding:

```ts
todosPlugin({
  store: drizzleStore(db, {
    resources: {
      todo: existingTasksTable,
    },
  }),
})
```

Where names or representations genuinely differ, explicit mapping is reasonable. This complexity belongs to the legacy integration path rather than every application.

The adapter should verify that:

- the Resource key exists;
- required fields are represented;
- column types and nullability are compatible;
- versioning requirements are met;
- required constraints and indexes exist; and
- the Store provides Praxem's required commit capabilities.

## Generation and migration workflow

```text
install or update plugin
        ↓
praxem db generate
        ↓
generated ORM schema changes
        ↓
ORM migration diff
        ↓
developer reviews migration
        ↓
ORM applies migration
        ↓
praxem db check
```

`praxem db generate` produces integration artifacts. It must not silently apply destructive production migrations.

## Compatibility checking

The developer-facing command should be simple:

```bash
praxem db check
```

Successful output:

```text
✓ todos.todo
✓ praxem.invocations
✓ praxem.projection_outbox

Database matches the installed plugin Resources.
```

A failure should identify the concrete mismatch and familiar repair path:

```text
✗ todos.todo

Plugin expects:
  version INTEGER NOT NULL

Database:
  column missing

Run:
  drizzle-kit generate
  drizzle-kit migrate
```

Developers should not need to understand migration ledgers or compatibility reports during normal operation.

## Schema fingerprint

Praxem can calculate a deterministic fingerprint from installed Resources and required runtime tables:

```text
installed Resource definitions
        ↓ canonical encoding
expected fingerprint = 8d2c...
```

After the ORM migration succeeds, the database records it:

```text
praxem_schema
  fingerprint = "8d2c..."
  applied_at  = "..."
```

At startup:

```text
calculate expected fingerprint
        ↓
read deployed fingerprint
        ↓
equal?
  yes → application ready
  no  → fail readiness with migration instructions
```

The fingerprint is a quick deterministic compatibility gate. It does not replace ORM migrations, optional structural checks, or validation of individual values. A migration must update it only after all associated schema changes succeed.

## Three validation layers

```text
1. Generated/static compatibility
   Resource fields can be represented by the selected ORM schema.

2. Deployment compatibility
   The physical database carries the expected migrated fingerprint.

3. Runtime value compatibility
   Individual values read from storage satisfy the Resource schema.
```

Every read should still validate the mapped Resource at the Store boundary:

```ts
const row = await store.read(id)
const todo = Todo.schema.parse(mapRow(row))
```

This catches corrupt or stale data. It cannot prove the presence of missing indexes, constraints, columns, or transactional support.

## Schema evolution and workers

Resources need explicit versions:

```ts
export const Todo = defineResource({
  id: 'todo',
  version: 3,
  fields: {
    // ...
  },
})
```

Rolling deployments introduce a compatibility problem:

```text
old worker understands Todo v2
new process writes Todo v3
queued Invocation reaches old worker
```

Initially, Praxem should require active runtime processes and background workers to match the current writable app and Resource revision. An incompatible worker must fail readiness or be rejected before claiming an Invocation.

Multi-version decoding and online compatibility windows can be added after real deployment pressure justifies them.

## Persistence capabilities

Not every backend provides identical guarantees. Praxem may require:

```ts
type StoreCapabilities = {
  atomicCommit: boolean
  optimisticConcurrency: boolean
  durableProjectionIntent: boolean
  transactionalThreadFinalization: boolean
  queryFields: readonly string[]
}
```

If a selected Store cannot satisfy the plugin or invocation lifecycle, Praxem should report the mismatch during application construction or readiness rather than silently weakening its guarantees.

## Portable contract, backend-specific representation

The same Resource may be stored through PostgreSQL, SQLite, Redis, DynamoDB, a remote API, or an in-memory test Store. Praxem cannot promise identical physical representation everywhere:

- PostgreSQL supports types and constraints absent from SQLite;
- Redis has no relational tables or foreign keys;
- DynamoDB storage is shaped by access patterns; and
- legacy databases may be intentionally denormalized.

The plugin therefore provides:

```text
portable logical Resource contract
+
default persistence intent
+
optional backend-specific Store implementation
```

Ordinary CRUD Resources should receive a zero-configuration relational path. Specialized plugins can ship custom Stores without changing their public Resource contract.

## Package shape

```text
@praxem/todos
  Resource, Action, Part, and Collection definitions

@praxem/todos/drizzle
  optional generated/default Drizzle integration

@praxem/todos/prisma
  optional generated/default Prisma integration

@praxem/todos/redis
  Redis key layout and atomic commit implementation
```

These may be package subpaths rather than separate packages. The important boundary is that domain definitions do not import a particular ORM.

## Development and production behavior

Development can be convenient:

```bash
praxem db generate
praxem db diff
praxem db check
```

Production must be conservative:

```text
check compatibility automatically
report the exact mismatch
fail readiness when incompatible
apply migrations only through an explicit deployment step
```

Praxem must never auto-alter production tables merely because a plugin was loaded.

## Todo flow

The Drizzle application creates its schema from installed plugins:

```ts
export const schema = drizzleSchema({
  plugins: [todosPlugin],
})

const db = drizzle(connection, { schema })

export const app = defineApp({
  plugins: [
    todosPlugin({
      store: drizzleStore(db),
    }),
  ],
})
```

The developer generates and reviews the migration using Drizzle's ordinary workflow. Praxem verifies the deployed fingerprint before accepting HTTP requests or background Invocations.

The Action uses the Praxem-aware Resource Store:

```ts
const todo = await ctx.resources.todo.update(
  input.todo.id,
  {
    status: 'completed',
    summary,
  },
  {
    expectedVersion: current.version,
  },
)
```

The selected Store knows how to commit that staged change, increment the physical version column, and persist projection intent using its backend's guarantees.

## First implementation scope

Start with one ORM rather than imagining a universal abstraction:

1. Complete the Redis Todo Store required by the invocation and projection spike.
2. Implement only the logical Resource field model needed by Todo.
3. Build one Drizzle integration because its table declarations are directly available to TypeScript.
4. Generate a migration and record the deployed schema fingerprint.
5. Test startup failure against an intentionally stale database.
6. Use the implementation friction to define the generic Store capability contract.
7. Add Prisma after the Drizzle path reveals which abstractions are genuinely portable.

Defer:

- universal schema conversion across every database;
- automatic legacy-schema inference;
- production auto-migration;
- complex relationship generation;
- online multi-version migrations;
- backend-independent transaction claims; and
- a second Praxem-owned migration engine.

## Core invariants

1. **Plugin authors define Resource structure once.**
2. **Application developers use their ORM's normal migration workflow.**
3. **Praxem derives integration artifacts rather than requiring duplicate field configuration.**
4. **The common path is zero mapping; legacy databases use explicit escape hatches.**
5. **The deployed database must match the installed Resource fingerprint before Praxem accepts work.**
6. **Runtime parsing validates stored values but does not substitute for migration compatibility.**
7. **Praxem never silently applies production schema changes when a plugin loads.**
8. **Backend capability differences are reported rather than hidden behind false portability.**

## Final position

> **Plugin authors define Resources once. Praxem derives validation, types, and default ORM schema artifacts. Applications use their familiar ORM migration workflow, and Praxem verifies the deployed database before running.**

The success criterion is straightforward: a developer installing an ordinary CRUD plugin should not manually duplicate its fields in Praxem, Prisma, and Drizzle configuration. They should see familiar ORM migrations, clear diffs, and an immediate actionable error when the deployed database is behind.
