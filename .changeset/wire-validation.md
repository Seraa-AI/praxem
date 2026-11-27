---
'@noda/protocol': minor
'@noda/core': minor
'@noda/client': minor
'@noda/node-ws': minor
---

Frames are checked on the wire, and every buffer has a ceiling.

- **`@noda/protocol`:** `decodeClientFrame` and `decodeServerFrame` now validate structure and return a typed frame instead of casting. They throw `FrameError` (`code: 'bad_request'`), whose message names the problem without echoing the input. Client frames are refused above `MAX_CLIENT_FRAME_BYTES` (1 MiB) before parsing, and their strings and part lists are length-bounded. `isClientFrame`, `isServerFrame`, `clientFrameProblem` and `serverFrameProblem` are exported.
- **Breaking:** a new `ErrorCode`, `'overloaded'` (HTTP 503, retryable), for a peer that is not keeping up. Exhaustive switches over `ErrorCode` need a case for it.
- **`@noda/core`:** a session holds at most `maxHeldFrames` (default 10,000) live frames while a join replays. Past that, the join is refused with `overloaded` and `SessionOptions.overloaded` is called, so the transport can drop the connection.
- **`@noda/node-ws`:** `maxFrameBytes` (enforced as the socket's `maxPayload`, close 1009), `maxBufferedBytes` (default 8 MiB of unsent data before the client is dropped with 1013), and `maxHeldFrames`. A malformed frame is answered with `bad_request` and the reason, rather than reported as a server fault.
- **`@noda/client`:** `websocketTransport` drops a malformed server frame and reports it through `onError` instead of throwing in the socket's event handler. It also caps its outbound queue at `maxPendingFrames` (default 1,000): `send` throws once that many frames are waiting for the socket.
