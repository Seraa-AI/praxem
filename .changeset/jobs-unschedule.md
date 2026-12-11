---
'@praxem/core': patch
---

`ctx.unschedule(key)` and `runtime.unschedule(key)` take back a job scheduled under `key` before it runs: a delayed job is removed, a repeating one stops. Inside an action it waits for the commit, as `ctx.schedule` does, so an action that rolls back cancels nothing, and with a transactional outbox it is recorded with the action's writes (a new `cancel` outbox record) and delivered in order, so cancelling then scheduling one key replaces the job. A runner takes work back with an optional `cancel(key)`, which `defineRunner` passes through and `inlineRunner` implements; `unschedule` refuses when the runner has none. An exhaustive `switch` over `OutboxRecord` needs a case for `kind: 'cancel'`.
