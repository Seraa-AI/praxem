---
'@noda/core': patch
---

Documentation now says what Noda guarantees, and its stale claims are fixed.

- A new **guarantees** page on the docs site lists each promise, its condition, and where it stops: invocations and transactions, request keys, projection and delivery, live views, authorization, external effects and overload. It is honest about the gaps. Projection intent is not atomic with the data, a Redis idempotency outcome can outlive a failed commit if the process dies, exactly-once external effects are never promised, and there is no producer backpressure or payload versioning yet.
- The README said projection defaults to `on-commit`; it defaults to `on-success`. Its status listed authorization, the session contract, frame validation and optimistic writes as missing; all four exist. `docs/internals.md` said the same about the default and that there was no outbox. The `Outbox` comment claimed the Redis outbox commits with the domain write; it does not.
- The getting-started example now runs as written, with an in-memory table in place of a declared one, and a test runs it through its own HTTP handler.
- What happens to a queued job or a stored part after an incompatible schema change is now tested and documented.
