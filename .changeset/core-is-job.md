---
'@praxem/core': patch
---

For runner drivers:

- `isJob(value)` checks a job read back from a queue: what a queue stores comes back as `unknown`, and anyone with access can add to it. It checks every field a job carries (action, principal, surface, thread, trace, plugin version, arming), and it is now also what core applies to jobs in its outbox, so a stored job with a malformed surface or thread is skipped, as an unreadable record already is, rather than run.
- A job a transactional outbox recorded, which its runner refuses as terminal (`RuntimeError` with `retryable: false`, options it can never take for instance), is dropped and logged as `schedule.refused`. Before, it was offered again on every pass and held back every job and cancel recorded after it under the same key.
