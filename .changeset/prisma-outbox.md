---
'@noda/prisma': minor
---

New package: `prismaTransactions(prisma)` runs each invocation in one Prisma interactive
transaction, and `prismaOutbox(prisma)` writes the outbox in it, so an action's projections and
scheduled jobs commit with its writes. Add the `NodaOutbox` model (`NODA_OUTBOX_MODEL`) to your
schema. Works with any generated Prisma client; it does not depend on yours.
