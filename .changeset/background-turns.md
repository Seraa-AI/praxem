---
'@noda/core': minor
---

A job or a nested call that writes into a thread now meets the same rules as a message. It is
authorized by the thread's `participate` policy before its first event (creating the thread as its
own principal if it is new), takes the thread's turn lease and carries it on every write, and stops
if the lease is lost; a nested call into the thread its own turn holds carries that lease. Before,
both wrote straight to the log: into another organization's thread, or while another process held
the turn.

Reading tightens to match. A thread with no definition is readable within its own organization, not
by everyone, and a log with no thread record (which background writes used to leave) is readable by
nobody. `turnLeaseMs` and `turnWaitMs` are now runtime options too.
