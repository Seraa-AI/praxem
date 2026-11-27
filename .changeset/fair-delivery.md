---
'@noda/core': patch
---

Delivering a burst of projections no longer holds the event loop, and draining a large backlog is no longer quadratic.

- **The projection drain yields between passes.** Over the in-memory backplane, each pass resolves without awaiting real I/O, so back-to-back passes held the event loop while a burst fanned out: up to 2 s for 1,000 sockets. No timer, socket read or other request ran in that time. The drain now yields before each follow-up pass, and the worst block measured fell from 799 ms to 34 ms, and from 1,967 ms to 218 ms.
- **The memory outbox's `pending(limit)` stops at the limit** instead of copying every record, so a backlog of n records no longer makes each pass O(n).
