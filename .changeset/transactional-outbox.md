---
'@noda/core': minor
'@noda/redis': patch
---

The outbox can join the invocation's transaction. `Outbox.append(records, tx)` takes the handle,
and an outbox that declares `transactional: true` writes inside it, so an action's projections and
the jobs it scheduled commit with its writes and roll back with them. The dispatcher (the projection
worker) now hands job records to their runners under the key they were scheduled with, so a job
enqueued twice after a crash is one job. Outboxes that cannot join (memory, Redis) keep the previous
behaviour: intent recorded after the fact, jobs queued after the commit.

New: `OutboxRecord`, `JobRecord`, `isJobRecord`, `parseOutboxRecord` for adapters, and
`createMemoryTransactionalOutbox()` for tests and in-memory apps. The Redis outbox parses stored
records with `parseOutboxRecord` instead of casting them.
