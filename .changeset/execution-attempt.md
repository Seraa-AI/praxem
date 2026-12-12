---
'@praxem/core': patch
'@praxem/bullmq': patch
---

An action run as a job knows which attempt it is: `ctx.execution.attempt`, from 1. BullMQ passes `attemptsMade + 1`; a wait for a known while, or a redelivery after a stall, keeps the number. The inline runner, which doesn't retry, always passes 1. It's absent for work that isn't a job.

A runner hands it over as the third argument of the `run` it's given in `consume`, `run(job, jobId, { attempt })`. `runJobOptions(jobId, delivery)` turns that into what `runtime.runJob` takes, leaving the attempt out when the runner gave none. A worker of your own calls `runtime.runJob(job, runJobOptions(jobId, delivery))`. New exports: `runJobOptions`, and the types `RunJob` and `Delivery`.
