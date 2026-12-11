---
'@praxem/core': minor
---

A scheduled job can be taken back, or replaced.

- `ctx.unschedule(key)` and `runtime.unschedule(key)` take back the job queued under `key` before it runs: a delayed job is removed, a repeating one stops.
- `schedule(action, input, { key, replace: true })` takes back what is queued under `key` and queues the new job, as one step. The job carries an `arming`, which `runJob` adds to the request key, so a replacement runs even when its key already ran, while a redelivery of it still replays. A plain schedule is unchanged: one key, one intent, run once.
- Inside an action both wait for the commit, so an action that rolls back changes nothing, and reach the runner in the order the action called them. With a transactional outbox they are recorded with the action's writes, as `cancel` records and one `job` record per replacement, and a failed cancel holds back what follows it under the same key. Without one, a replacement whose cancel failed is dropped and logged as `schedule.dropped`.
- A runner takes work back with an optional `cancel(key)`. `defineRunner` passes it through, and `inlineRunner` implements it. `unschedule` and `replace` refuse when the runner has none.
- Nested calls name their scheduling by the outermost request, so a retried request records the same jobs.

Breaking:

- `OutboxRecord` has a new `kind: 'cancel'` member (`CancelRecord`), so an exhaustive `switch` over it needs a case.
- `RuntimeEnv` and `BaseContext` have a required `unschedule`, so code that builds either by hand, such as a test fake, needs one.
- `inlineRunner` treats an enqueue of a key it already holds as the same job, as BullMQ does. Before, a second enqueue under a held key set a second timer, and both ran.
- A job a nested call schedules without a `key` gets a different default key than before, derived from the outermost request.
- In a deploy that mixes versions, an older process skips a `cancel` record it cannot read and delivers what follows it, and claims a replacement under its key alone, so a replacement whose key already ran replays there. Deploy the new version to every process before relying on `unschedule` or `replace`.
- Replacement is ordered while one process delivers a key's records. Every process drains the outbox after it commits, and two delivering the same records can hand over a cancel late, after the replacement behind it.
