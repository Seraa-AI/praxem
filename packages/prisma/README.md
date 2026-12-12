# @praxem/prisma

Praxem on Prisma: one transaction per invocation by default, and an outbox in your database, so an action's
projections and the jobs it schedules commit with its writes and roll back with them.

```bash
pnpm add @praxem/prisma @praxem/core
```

## 1. Add the outbox models

```prisma
model PraxemOutbox {
  seq       Int      @id @default(autoincrement())
  id        String   @unique
  kind      String
  payload   Json
  createdAt DateTime @default(now())
}

model PraxemOutboxLease {
  name      String   @id
  holder    String
  expiresAt DateTime
}
```

The same text is exported as `PRAXEM_OUTBOX_MODEL`. Migrate as you migrate everything else.

## 2. Give the runtime both

```ts
import { prismaOutbox, prismaTransactions } from '@praxem/prisma'

createPraxem({
  app,
  storage: {
    ...redis(process.env.REDIS_URL), // backplane, threads, idempotency
    transactions: prismaTransactions(prisma),
    outbox: prismaOutbox(prisma),
  },
})
```

## 3. Have your stores write through the transaction

A store factory receives the invocation's transaction as `tx`:

```ts
const isTransaction = (handle: unknown): handle is Prisma.TransactionClient =>
  typeof handle === 'object' && handle !== null && '$executeRaw' in handle

store: () => ({ principal, tx }) => ({
  todos: resourceStore('todo', todoTable(isTransaction(tx) ? tx : prisma, principal.orgId), {
    serves: TodoSchema,
  }),
}),
```

## What you get

`ctx.schedule(...)` and every projection are written in the same Postgres transaction as the
action's rows. A rollback takes them with it; a commit cannot happen without them. After the
commit, the dispatcher hands each job to its runner under the key it was scheduled with, and deletes
the row. A crash before that is recovered by the next process to drain: projections at once, jobs
and cancels once the crashed process's delivery lease lapses (30 s). A crash after the enqueue
and before the delete enqueues again under the same key, which BullMQ's `jobId` and Temporal's
`workflowId` make one job.

Keep a transaction short: an action that waits on a model or a provider should be split into
actions that each commit.

Apache-2.0. Part of [Praxem](https://github.com/Seraa-AI/praxem#readme).
