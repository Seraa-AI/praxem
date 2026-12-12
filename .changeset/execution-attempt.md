---
'@praxem/core': patch
'@praxem/bullmq': patch
---

An action run as a job knows which attempt it is: `ctx.execution.attempt`, from 1. BullMQ passes `attemptsMade + 1` (a wait for a known while doesn't count), and the inline runner, which doesn't retry, always 1. It's absent for work that isn't a job.

A runner hands it over as the third argument of the `run` it's given in `consume`, `run(job, jobId, { attempt })`, and `runtime.runJob(job, { jobId, attempt })` takes it. A worker of your own that calls `runJob` passes it on the same way. New exported types: `RunJob`, `Delivery`.
