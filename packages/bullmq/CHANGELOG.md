# @praxem/bullmq

## 0.8.0

### Patch Changes

- @praxem/core@0.8.0

## 0.7.0

### Patch Changes

- @praxem/core@0.7.0

## 0.6.1

### Patch Changes

- @praxem/core@0.6.1

## 0.6.0

### Minor Changes

- 8df3a75: `pause(queue?)` and `resume(queue?)` on the BullMQ runner stop and restart this process's workers, for every queue or one. `pause` resolves once the jobs they were running finish. It lives in the process rather than in Redis, so flushing Redis between tests doesn't clear it, and pausing before the runner consumes opens its workers paused. BullMQ's own `queue.pause()`, the flag in Redis every worker obeys, is unchanged.

  Resuming one queue of a fully paused runner leaves the rest paused, before or after the runner starts. A queue named before start that the app doesn't have is refused when the runner starts.

  Breaking: `BullmqRunner` has two new required members, so a hand-written implementation of it, such as a test double, needs `pause` and `resume`.

### Patch Changes

- eabe728: An action run as a job knows which attempt it is: `ctx.execution.attempt`, from 1. BullMQ passes `attemptsMade + 1`; a wait for a known while, or a redelivery after a stall, keeps the number. The inline runner, which doesn't retry, always passes 1. It's absent for work that isn't a job.

  A runner hands it over as the third argument of the `run` it's given in `consume`, `run(job, jobId, { attempt })`. `runJobOptions(jobId, delivery)` turns that into what `runtime.runJob` takes, leaving the attempt out when the runner gave none. A worker of your own calls `runtime.runJob(job, runJobOptions(jobId, delivery))`. New exports: `runJobOptions`, and the types `RunJob` and `Delivery`.

- c15996d: `runtime.scheduled(key, { runner? })` says where a keyed job stands: `'queued'`, `'running'`, or `undefined` once it finished, failed for good, was taken back, or never existed. A job committed to a transactional outbox but not yet dispatched already reads as `'queued'`, and one with a cancel waiting there as gone, unless it is already running: a cancel never takes back a running job. It's a reading, not a lock.

  A runner reports with a new optional `state(key)`, also on `defineRunner`. The BullMQ runner has one: a repeating rule that stands is `'queued'`, an active job `'running'`. The inline runner has one too. `scheduled` names a runner without one rather than guessing. New exported types: `ScheduledState`, `ScheduledOptions`.

- Updated dependencies [eabe728]
- Updated dependencies [de11a99]
- Updated dependencies [4a40e2c]
- Updated dependencies [9158709]
- Updated dependencies [c15996d]
- Updated dependencies [9ab2158]
  - @praxem/core@0.6.0

## 0.5.0

### Patch Changes

- 0c7286f: New package: `@praxem/bullmq`, BullMQ as a job runner with several queues, routed by action. Install it with `bullmq` and `ioredis`.

  - `bullmq({ connection, queues?, defaults?, defaultQueue?, consume?, prefix? })` is one runner over every queue the app's plugins declare. Each queue has its own worker, `concurrency`, `limiter`, `attempts`, `backoff` and retention, layered from the package's defaults through `defaults`, the plugin and the app. A setting written as `undefined` leaves the layer below it standing.
  - A plugin declares its queues with the `queues({ queues, default })` extension, and an action names its own with `queue(name)`. Call sites never name a queue. The app routes first (`queues[name].actions`), then the action, its plugin, and `defaultQueue`.
  - Hooks per queue (`completed`, `failed`, `dead`, `stalled`) and named handlers for jobs that aren't actions, from a plugin (the server half of `queues`, built from the app's services) or the app. `runner.queue(name)` gives the opened BullMQ queue. `deliver` runs Praxem's jobs on a `Worker` of your own.
  - Praxem's keys become job ids BullMQ accepts: BullMQ refuses an id that is an integer, or that contains `:` unless it splits into exactly three parts. A `runtime.schedule` without a key is given one, which `unschedule` takes. Actions run under the key the runtime chose.
  - A replacement lands or fails: one whose old job finished clears it, one whose old job is still running fails the enqueue rather than being dropped in silence, and two at once leave one standing.
  - A terminal refusal fails the job on its first attempt; a refusal with a known while is waited out without spending an attempt, up to `maxDeferrals`. A schedule's own BullMQ options (`priority`, `attempts`, `backoff`, `lifo`, `repeat`) are checked before BullMQ sees them, unknown fields of a `repeat` rule included, and one it would misread is refused as terminal.
  - While Redis is out of reach, each queue logs `runner.unreachable` at most once a minute; every other worker failure is logged as `runner.worker-error`. Stopping waits up to `closeTimeoutMs` (30 s) for a worker's jobs, then goes on without it, since BullMQ's own close never returns while Redis is out of reach.
  - Settings are checked where they are written, unknown fields included, and misrouting is refused at start: a route to a queue nobody declares, a queue two plugins declare, a handler named like an action.

  Moving from a hand-written BullMQ runner: a key containing `:` or `%`, or one that is an integer, now has a different job id, so `unschedule` or `replace` of such a key doesn't reach a job the old runner queued under it. Let those jobs drain, or remove them, before relying on either.

- Updated dependencies [0c7286f]
- Updated dependencies [4129819]
  - @praxem/core@0.5.0
