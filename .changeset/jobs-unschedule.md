---
'@praxem/core': minor
---

A scheduled job can be taken back. `ctx.unschedule(key)` and `runtime.unschedule(key)` remove the job queued under `key` before it runs: a delayed job is removed, a repeating one stops.

- Inside an action it waits for the commit, as `ctx.schedule` does, so an action that rolls back cancels nothing. With a transactional outbox it is recorded with the action's writes, as a new `cancel` outbox record.
- An action's schedules and cancels reach the runner in the order it called them, each taking its place at the call, awaited or not. A failed job or cancel holds back what follows it under the same key until it is delivered, so cancelling then scheduling one key replaces the job.
- Each scheduling is an arming of its own. Its outbox record is `job:<arming>` rather than `job:<key>`, so two armings of one key are two records, and the job carries `arming`, which `runJob` adds to the request key. A job re-armed under a key that already ran therefore runs, while a redelivery of one arming still replays its first outcome.
- A runner takes work back with an optional `cancel(key)`. `defineRunner` passes it through; `inlineRunner` implements it, and now treats an enqueue of a key it already holds as the same job. `unschedule` refuses when the runner has none.

Breaking:

- `OutboxRecord` has a new `kind: 'cancel'` member (`CancelRecord`), so an exhaustive `switch` over it needs a case.
- `RuntimeEnv` and `BaseContext` have a required `unschedule`, so code that builds either by hand, such as a test fake, needs one.
- Job records are now `job:<arming>`. Records already pending under `job:<key>` are delivered as before.
- In a deploy that mixes versions, an older process skips a `cancel` record it cannot read and delivers what follows it. Drain the outbox, or deploy the new version to every process, before relying on unschedule.
