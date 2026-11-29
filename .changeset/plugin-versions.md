---
'@noda/core': minor
---

A plugin can declare `version` (a whole number, default 1). Every job records the version of its
action's plugin as `pluginVersion`. A process running an older version refuses such a job with a
retryable `conflict` and `retryAfterMs`, instead of reading work it predates, so after a rollback or
during a rolling deploy the job waits for a process that understands it. A job recorded before
versions existed counts as version 1.
