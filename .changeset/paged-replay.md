---
'@noda/core': minor
'@noda/redis': minor
---

A long thread is replayed a page at a time.

- **`ThreadStore.readFrom(threadId, cursor?, limit?)`** takes a limit. A store that ignores it is slower, not wrong: the replay asks again from the last cursor until a page comes back short. The memory and Redis stores honour it (`XRANGE … COUNT`).
- **The session replays in pages of 1,000**, yielding between pages and stopping if the socket closes. Reading a thread whole held all of it for every join: a 100,000-event thread was about 99 MB of peak heap per joiner on Redis, now about 53 MB, with no page held after it is sent.
- **The memory store finds a cursor by binary search** rather than filtering the whole log, so paging does not make a replay quadratic.
