---
'@praxem/core': minor
---

`serialTransactions(runner)` runs a database's transactions one at a time, for single-writer databases like SQLite. Under libSQL, parallel transactions fail with `SQLITE_BUSY`, and a busy timeout blocks the event loop. Past `maxQueued` waiting transactions (256 by default), a request is refused with a retryable `overloaded`. Nested `ctx.invoke` calls join their caller's transaction and never queue.
