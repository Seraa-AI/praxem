---
'@noda/core': minor
---

A job an action schedules with `ctx.schedule` is queued only once the action commits, and dropped if
it rolls back. Previously a failed commit left the job queued for state that never existed. The id
`ctx.schedule` returns inside an action is now the job's key: the caller's `key`, or one derived
from the request, the same on every retry of it. A queue failure after the commit is logged as
`schedule.enqueue-failed` rather than failing a call whose writes landed.
