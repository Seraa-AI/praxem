---
'@praxem/core': patch
'@praxem/bullmq': patch
---

`runtime.scheduled(key, { runner? })` says where a keyed job stands: `'queued'`, `'running'`, or `undefined` once it finished, failed for good, was taken back, or never existed. A job committed to a transactional outbox but not yet dispatched already reads as `'queued'`, and one with a cancel waiting there as gone, unless it is already running: a cancel never takes back a running job. It's a reading, not a lock.

A runner reports with a new optional `state(key)`, also on `defineRunner`. The BullMQ runner has one: a repeating rule that stands is `'queued'`, an active job `'running'`. The inline runner has one too. `scheduled` names a runner without one rather than guessing. New exported types: `ScheduledState`, `ScheduledOptions`.
