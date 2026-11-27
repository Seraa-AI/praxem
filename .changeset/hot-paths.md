---
'@noda/core': patch
---

Fixes found by load testing.

- **Keyed invocations no longer slow down over a day.** The memory idempotency store scanned every claim on every `begin` to expire old ones, so each keyed call cost more than the last for the whole 24-hour TTL. That made the store 54% of CPU under load, and it blocked the event loop. Expiry now reads completions in order and stops at the first one still live. Keyed mutations went from 15.8k/s to 45.4k/s on memory storage.
- **Projections are delivered promptly under concurrent writes.** A drain requested while another ran was dropped, so its records waited for the retry timer (one second by default), 100 per tick. A request made during a pass now runs another pass straight after, and a full batch goes again at once.
- **A projection drain never crashes the process.** A failure reading the outbox or marking records delivered escaped as an unhandled rejection, which a Redis blip at the wrong moment, or shutting down, could turn into a crash. Both are now reported, and the records stay pending. `runtime.close()` waits for a pass in flight before storage closes. **Breaking for custom workers:** `ProjectionWorker.stop()` now returns a promise.
