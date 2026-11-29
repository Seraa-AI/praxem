---
'@noda/core': minor
---

`runtime.announce(changes, { tx? })` tells watchers about changes no action wrote: a code path that
hasn't moved to an action yet, a script, an import. Each change goes out as an invalidation, and
with `tx` on a transactional outbox only if that write commits. `announcements(changes)` builds the
same outbox records for a process that writes the database without running Noda, such as a
collaboration server, to append in its own transaction.
