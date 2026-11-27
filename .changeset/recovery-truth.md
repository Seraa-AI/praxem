---
'@noda/core': patch
'@noda/redis': patch
'@noda/client': patch
---

Recovery after a failure reports what actually happened.

- **A failed commit no longer leaves a successful outcome behind.** `complete` records an idempotency outcome inside the invocation's transaction. When the commit then failed, `release` refused to remove a completed claim, so a retry with the same request key returned success for work that had rolled back. `IdempotencyStore.release` now removes the attempt's claim whether or not it completed. The token check still stops a superseded attempt from touching a newer one. A custom store must follow the new contract. A store that joins the transaction has no remaining window; Redis keeps one if the process dies mid-failure (see `TODO.md`).
- **Rejoining after an expired cursor keeps the replayed history.** The server sends the whole thread, then `topic.ready` with `resume: 'expired'`, and the client used to empty the thread on `ready`, discarding what it had just received. The client now records the events replayed since it sent the join and, on an expired `ready`, rebuilds the thread from them.
- **Thread frames apply in arrival order.** A part whose schema validates asynchronously could land after a later text delta that appends to it, losing the delta, and `topic.ready` could be handled before the replay it ends. Frames for a thread are now applied through one queue, which a `reset` invalidates.
