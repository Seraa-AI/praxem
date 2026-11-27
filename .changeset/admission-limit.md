---
'@noda/core': minor
'@noda/node-ws': minor
---

A process past its capacity refuses work deliberately instead of slowing down for everyone.

- **HTTP:** `createHttpHandler({ maxInFlight })` and `createNoda({ maxInFlight })` (default `DEFAULT_MAX_IN_FLIGHT`, 1,024). Past it, a request is answered at once with 503 `overloaded`, `retryable: true`, `retryAfterMs` and a `Retry-After` header, before its body is read or its principal resolved. `Infinity` turns it off.
- **Sockets:** `SessionOptions.maxFramesInFlight` and `attachNodeSockets({ maxFramesInFlight })` (default 256 per connection). Past it, a frame is refused with an `overloaded` error naming it, and its topic when it has one, rather than queued.
- **Why it matters:** an unbounded process accepts everything and slows until callers time out, and a timed-out mutation is one the caller cannot tell happened. A refusal is cheap, says when to come back, and leaves nothing ambiguous.
