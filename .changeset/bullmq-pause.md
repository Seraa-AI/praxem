---
'@praxem/bullmq': patch
---

`pause(queue?)` and `resume(queue?)` on the BullMQ runner stop and restart this process's workers, for every queue or one. `pause` resolves once the jobs they were running finish. It lives in the process rather than in Redis, so flushing Redis between tests doesn't clear it, and pausing before the runner consumes opens its workers paused. BullMQ's own `queue.pause()`, the flag in Redis every worker obeys, is unchanged.
