# @praxem/node-ws

## 0.8.0

### Patch Changes

- @praxem/core@0.8.0
- @praxem/protocol@0.8.0

## 0.7.0

### Patch Changes

- @praxem/core@0.7.0
- @praxem/protocol@0.7.0

## 0.6.1

### Patch Changes

- d87c9fd: `ws` is required at `^8.23.0`, so an app can no longer resolve a version affected by GHSA-37g9-w4hg-h9qr, where a client flooding pings could exhaust the server's memory with queued pongs. If your lockfile pins an older `ws` 8.x, updating `@praxem/node-ws` brings it up to the fixed version.
  - @praxem/core@0.6.1
  - @praxem/protocol@0.6.1

## 0.6.0

### Patch Changes

- Updated dependencies [eabe728]
- Updated dependencies [de11a99]
- Updated dependencies [4a40e2c]
- Updated dependencies [9158709]
- Updated dependencies [c15996d]
- Updated dependencies [9ab2158]
  - @praxem/core@0.6.0
  - @praxem/protocol@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies [0c7286f]
- Updated dependencies [4129819]
  - @praxem/core@0.5.0
  - @praxem/protocol@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies [e529b47]
- Updated dependencies [e723b24]
  - @praxem/core@0.4.0
  - @praxem/protocol@0.4.0

## 0.3.1

### Patch Changes

- @praxem/core@0.3.1
- @praxem/protocol@0.3.1

## 0.3.0

### Patch Changes

- Updated dependencies [c525588]
- Updated dependencies [72a11b9]
- Updated dependencies [f590535]
- Updated dependencies [ea79db7]
- Updated dependencies [3ed6c8e]
- Updated dependencies [cdbce09]
  - @praxem/core@0.3.0
  - @praxem/protocol@0.3.0

## 0.2.0

### Minor Changes

- b2b39a2: Actions, reads and socket upgrades from another site are refused. Browsers send cookies with cross-site handshakes and POSTs, so with cookie auth another site's page could otherwise open a socket or run an action as the signed-in user. A request whose `Origin` isn't the page's own now gets `403` (`forbidden` for HTTP). Requests with no `Origin`, such as servers, scripts and tests, still pass. Serving the app from another origin than the API, or behind a proxy that rewrites `Host`? List the origins with `createPraxem({ allowedOrigins })`, or pass `'*'` to turn the check off. `originAllowed` is exported for hosts that check upgrades themselves.
- 33174ba: Noda is now Praxem, in code as well as on npm. Every `Noda` name in the public API becomes `Praxem`: `createNoda` → `createPraxem`, `Noda` → `Praxem`, `NodaProvider` → `PraxemProvider`, `useNodaClient` → `usePraxemClient`, `createNodaHooks` → `createPraxemHooks`, `nodaStart` → `praxemStart`, `nodaSockets` → `praxemSockets`, `nodaExpress` → `praxemExpress`, `NodaModule` → `PraxemModule`, `nodaOutbox` → `praxemOutbox`, `NODA_OUTBOX_MODEL` → `PRAXEM_OUTBOX_MODEL`, and the matching option and type names. The `noda` option on `@praxem/vite` and `@praxem/nest` is now `praxem`.

  What 0.1.0 stored or emitted changes too: Redis keys move from `noda:{namespace}:` to `praxem:{namespace}:`, idempotency keys from `noda_…` to `praxem_…`, the Prisma model from `NodaOutbox` to `PraxemOutbox`, `ThreadView`'s CSS classes from `noda-*` to `praxem-*`, and the environment variable from `NODA_LOG_LEVEL` to `PRAXEM_LOG_LEVEL`.

### Patch Changes

- Updated dependencies [cd04d82]
- Updated dependencies [78457a3]
- Updated dependencies [7eeda89]
- Updated dependencies [f9d07b0]
- Updated dependencies [5886f4b]
- Updated dependencies [f9bab1b]
- Updated dependencies [b2b39a2]
- Updated dependencies [fe7ffda]
- Updated dependencies [33174ba]
- Updated dependencies [c9278c2]
- Updated dependencies [3597788]
- Updated dependencies [357f455]
- Updated dependencies [0600d45]
  - @praxem/core@0.2.0
  - @praxem/protocol@0.2.0

## 0.1.0

### Minor Changes

- 8fbb036: A process past its capacity refuses work deliberately instead of slowing down for everyone.

  - **HTTP:** `createHttpHandler({ maxInFlight })` and `createNoda({ maxInFlight })` (default `DEFAULT_MAX_IN_FLIGHT`, 1,024). Past it, a request is answered at once with 503 `overloaded`, `retryable: true`, `retryAfterMs` and a `Retry-After` header, before its body is read or its principal resolved. `Infinity` turns it off.
  - **Sockets:** `SessionOptions.maxFramesInFlight` and `attachNodeSockets({ maxFramesInFlight })` (default 256 per connection). Past it, a frame is refused with an `overloaded` error naming it, and its topic when it has one, rather than queued.
  - **Why it matters:** an unbounded process accepts everything and slows until callers time out, and a timed-out mutation is one the caller cannot tell happened. A refusal is cheap, says when to come back, and leaves nothing ambiguous.

- 48ecbbd: `nodaExpress(noda)` mounts Noda in an Express app: routes as middleware, and `attach(server)` for
  the socket upgrade, closing the runtime with the server. Requests whose body an earlier middleware
  already parsed (`express.json()`, Nest's default parser) are now read from `req.body` instead of an
  empty stream.
- dc2fc86: First published release. Actions, resources, threads and typed parts in `@praxem/core`; the wire contract in `@praxem/protocol`; a typed client with a normalized, version-guarded cache in `@praxem/client` and its React bindings in `@praxem/react`; Node socket handling in `@praxem/node-ws`; and Redis storage — thread log, backplane, outbox and idempotency claims — in `@praxem/redis`.
- 82caa0d: A socket now opens with `hello`. The client sends the protocol version and an optional `token`, and
  the server answers `welcome` before it reads anything else.

  - **Bearer tokens on sockets.** `websocketTransport(url, { token })` sends a credential the
    browser cannot put on an upgrade. The server hands it to your principal resolver as
    `Authorization: Bearer`, so one resolver covers HTTP and the socket.
  - **Refusals end the retrying.** A refused principal closes with 4403 and an unsupported version
    with 4426. The client then stops as `unauthorized` or `incompatible` instead of reconnecting
    forever, and `reconnect()` tries again. The close codes are exported as `SOCKET_CLOSE`.
  - **Fixed: early frames were lost.** Frames a client sent while its principal was still
    resolving were silently dropped. They are now held and read in order.

- ea5c114: Live sockets can be re-checked after access changes.

  - **`Session.revalidate(principal?)`** re-runs the join check for every topic a socket holds, optionally as an updated identity. It waits for joins still in flight first. Each topic now refused is unsubscribed and the client is sent a `forbidden` error naming it. A check that cannot answer refuses.
  - **`attachNodeSockets({ validateSession, revalidateEveryMs })`**: the host's policy, asked on a timer (default one minute) and on demand. `false` ends the socket (4401) after telling the client. A principal carries on as that identity. `true` carries on. `adapter.revalidate({ orgId?, userId? })` re-checks this process's matching sockets.
  - **`runtime.revalidateSessions({ orgId?, userId? })`** broadcasts a `sessions.revalidate` control message, so every process re-checks its matching sockets.
  - **`@praxem/client`** forgets what it held for a topic it is refused: the record (without a tombstone, so it can return if access does), the list (back to unread) or the thread.
  - **Breaking:** `TopicScheme` gains `sessionControl()`. `ControlMessage` gains `sessions.revalidate`. `isControlMessage` and `isClientBound` are the one place that decides what a session may forward, replacing a check that only knew `thread.cancel`.

- 455f8e6: Frames are checked on the wire, and every buffer has a ceiling.

  - **`@praxem/protocol`:** `decodeClientFrame` and `decodeServerFrame` now validate structure and return a typed frame instead of casting. They throw `FrameError` (`code: 'bad_request'`), whose message names the problem without echoing the input. Client frames are refused above `MAX_CLIENT_FRAME_BYTES` (1 MiB) before parsing, and their strings and part lists are length-bounded. `isClientFrame`, `isServerFrame`, `clientFrameProblem` and `serverFrameProblem` are exported.
  - **Breaking:** a new `ErrorCode`, `'overloaded'` (HTTP 503, retryable), for a peer that is not keeping up. Exhaustive switches over `ErrorCode` need a case for it.
  - **`@praxem/core`:** a session holds at most `maxHeldFrames` (default 10,000) live frames while a join replays. Past that, the join is refused with `overloaded` and `SessionOptions.overloaded` is called, so the transport can drop the connection.
  - **`@praxem/node-ws`:** `maxFrameBytes` (enforced as the socket's `maxPayload`, close 1009), `maxBufferedBytes` (default 8 MiB of unsent data before the client is dropped with 1013), and `maxHeldFrames`. A malformed frame is answered with `bad_request` and the reason, rather than reported as a server fault.
  - **`@praxem/client`:** `websocketTransport` drops a malformed server frame and reports it through `onError` instead of throwing in the socket's event handler. It also caps its outbound queue at `maxPendingFrames` (default 1,000): `send` throws once that many frames are waiting for the socket.

### Patch Changes

- 3200d6e: Packages resolve correct type declarations for both `import` and `require` consumers, and export `./package.json`. A consumer emitting declarations can export their own `defineApp(...)` result (the store type is now the named `BoundResourceStore`). `@praxem/redis` takes `ioredis` 5 or 6 as a peer dependency and accepts either major's client; `redisOptions` no longer passes `replyMapping`, because the stores parse RESP2 replies.
- db37972: An exception that is not a `RuntimeError` no longer reaches a client with its own text. It arrives as `action_failed` with the message `"<action id>" failed.` (or `internal`, outside an action), over HTTP, thread events and the socket alike, and the original is logged on the server as `invocation.failed`, `thread.turn-failed` or `http.unhandled`. A server-side caller of `runtime.invoke` still has it as `error.cause`.

  To show a client a message, throw one of `errors.*` (`errors.notFound('No such note')`) or a `RuntimeError`; those pass through unchanged. `toWireError(error)` is exported for hosts that serialize errors themselves.

- Updated dependencies [88eb05f]
- Updated dependencies [42d4fad]
- Updated dependencies [8fbb036]
- Updated dependencies [809f396]
- Updated dependencies [c07e715]
- Updated dependencies [4f27368]
- Updated dependencies [6bd14f6]
- Updated dependencies [d44758e]
- Updated dependencies [6ff03f3]
- Updated dependencies [b6306a9]
- Updated dependencies [ae4aace]
- Updated dependencies [13c1249]
- Updated dependencies [dc2fc86]
- Updated dependencies [aa82ce6]
- Updated dependencies [82caa0d]
- Updated dependencies [fe52323]
- Updated dependencies [e9172f0]
- Updated dependencies [e67366d]
- Updated dependencies [3200d6e]
- Updated dependencies [d9d0e8e]
- Updated dependencies [d181d24]
- Updated dependencies [ffe9666]
- Updated dependencies [f27e8d7]
- Updated dependencies [7c17088]
- Updated dependencies [52a6d90]
- Updated dependencies [db37972]
- Updated dependencies [dfc71bb]
- Updated dependencies [a060313]
- Updated dependencies [ea5c114]
- Updated dependencies [9e98593]
- Updated dependencies [77fa0d5]
- Updated dependencies [bc3eec9]
- Updated dependencies [455f8e6]
  - @praxem/core@0.1.0
  - @praxem/protocol@0.1.0
