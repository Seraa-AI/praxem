---
'@praxem/bullmq': minor
---

`pause(queue?)` and `resume(queue?)` on the BullMQ runner stop and restart this process's workers, for every queue or one. `pause` resolves once the jobs they were running finish. It lives in the process rather than in Redis, so flushing Redis between tests doesn't clear it, and pausing before the runner consumes opens its workers paused. BullMQ's own `queue.pause()`, the flag in Redis every worker obeys, is unchanged.

Resuming one queue of a fully paused runner leaves the rest paused, before or after the runner starts. A queue named before start that the app doesn't have is refused when the runner starts.

Breaking: `BullmqRunner` has two new required members, so a hand-written implementation of it, such as a test double, needs `pause` and `resume`.
