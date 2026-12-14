# @praxem/protocol

## 0.8.0

## 0.7.0

## 0.6.1

## 0.6.0

## 0.5.0

## 0.4.0

## 0.3.1

## 0.3.0

### Minor Changes

- c525588: A read computed from many records, such as a total, can now update live. Declare what it depends on with `dependsOn`: a resource type, meaning any record of it in the caller's organization, or a collection, as a list or a function of the input. `useRead(action, input)` in React, or `client.read` outside it, shows the result and reads it again when any of those change, in this tab or another. Changes that arrive while a read is in flight cause one more read, not one each.

  Every write now also publishes one `type.changed` frame per resource type it touched, to that type's topic in the writer's organization. It carries no record. Watching it is allowed to whoever may list the type in that organization. `runtime.announce` takes an `orgId` on a resource to do the same for a change made outside an action. A live read sends `praxem-read-only: 1`, and the runtime refuses anything but a read for it (`InvokeOptions.readOnly`), so a mutation passed to `useRead` never runs. A custom `HttpTransport` forwards the new `readOnly` call option as that header, and an API served cross-origin with an explicit `Access-Control-Allow-Headers` list must allow it.

  Breaking:

  - A custom `TopicScheme` needs `type(orgId, type)` and `typeOf(topic)`. The default scheme uses `changes/<type>/<orgId>`; an app topic of that shape whose type isn't a declared resource still reaches the app's own definition.
  - A `dependsOn` list naming neither a resource type nor an owned collection, or set on an action that isn't a read, is refused when the runtime is created. A name returned by a `dependsOn` function is checked when the read runs.
  - `ServerFrame` has a new `type.changed` member, so an exhaustive `switch` over it needs a case.

## 0.2.0

### Minor Changes

- 5886f4b: HTTP request bodies over `maxBodyBytes`, 1 MiB by default, are refused with 413 and the new `too_large` error code before they are buffered. Bodies used to be read whole with no ceiling, so one request could hold as much memory as it sent. The default matches the socket frame limit. Raise it with `createPraxem({ maxBodyBytes })`.
- 33174ba: Noda is now Praxem, in code as well as on npm. Every `Noda` name in the public API becomes `Praxem`: `createNoda` → `createPraxem`, `Noda` → `Praxem`, `NodaProvider` → `PraxemProvider`, `useNodaClient` → `usePraxemClient`, `createNodaHooks` → `createPraxemHooks`, `nodaStart` → `praxemStart`, `nodaSockets` → `praxemSockets`, `nodaExpress` → `praxemExpress`, `NodaModule` → `PraxemModule`, `nodaOutbox` → `praxemOutbox`, `NODA_OUTBOX_MODEL` → `PRAXEM_OUTBOX_MODEL`, and the matching option and type names. The `noda` option on `@praxem/vite` and `@praxem/nest` is now `praxem`.

  What 0.1.0 stored or emitted changes too: Redis keys move from `noda:{namespace}:` to `praxem:{namespace}:`, idempotency keys from `noda_…` to `praxem_…`, the Prisma model from `NodaOutbox` to `PraxemOutbox`, `ThreadView`'s CSS classes from `noda-*` to `praxem-*`, and the environment variable from `NODA_LOG_LEVEL` to `PRAXEM_LOG_LEVEL`.

- 357f455: Calling an action before Praxem has started, for example from the top of the module that creates the runtime, is refused with a new `unavailable` code. The message says to run boot work in `onStart`, which runs once storage is open. Against Redis, the call used to fail inside ioredis ("Stream isn't writeable") and take the dev server down. HTTP requests that arrive during startup get a retryable 503. Storage with nothing to connect, such as memory storage, is open from the start, so tests are unaffected.

## 0.1.0

### Minor Changes

- d44758e: A list can be sent the entries that joined and left, instead of being told to read again.

  - **`resourceStore(…, { mergeable(name) })`** marks lists whose membership is the same for everyone allowed to watch them. A create, move or delete on such a list produces a `collection.changed` frame carrying the records that joined and the refs that left, instead of `collection.invalidated`. Only use it for a scoped name whose `collections.canWatch` admits just the people who share it, because the frame carries the record to every watcher.
  - **The HTTP response** carries the same entries in its `changes`. The client that made the call updates its list from the action's return value, with no read.
  - **The client** (`NormalizedCache.mergeCollection`) appends entries through the version-guarded projection path and removes leavers. It reads again instead when a further page is unread or a read is already owed. It moves the list's revision, so a read that left before the change cannot put the old membership back.
  - **Fix:** a store's `update` now works out which lists a record left before writing it. A store that updates an object in place used to report no move, so the list a record left was never told.
  - **New in `@praxem/protocol`:** the `collection.changed` server frame and `CollectionEntryWire`.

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

- 455f8e6: Frames are checked on the wire, and every buffer has a ceiling.

  - **`@praxem/protocol`:** `decodeClientFrame` and `decodeServerFrame` now validate structure and return a typed frame instead of casting. They throw `FrameError` (`code: 'bad_request'`), whose message names the problem without echoing the input. Client frames are refused above `MAX_CLIENT_FRAME_BYTES` (1 MiB) before parsing, and their strings and part lists are length-bounded. `isClientFrame`, `isServerFrame`, `clientFrameProblem` and `serverFrameProblem` are exported.
  - **Breaking:** a new `ErrorCode`, `'overloaded'` (HTTP 503, retryable), for a peer that is not keeping up. Exhaustive switches over `ErrorCode` need a case for it.
  - **`@praxem/core`:** a session holds at most `maxHeldFrames` (default 10,000) live frames while a join replays. Past that, the join is refused with `overloaded` and `SessionOptions.overloaded` is called, so the transport can drop the connection.
  - **`@praxem/node-ws`:** `maxFrameBytes` (enforced as the socket's `maxPayload`, close 1009), `maxBufferedBytes` (default 8 MiB of unsent data before the client is dropped with 1013), and `maxHeldFrames`. A malformed frame is answered with `bad_request` and the reason, rather than reported as a server fault.
  - **`@praxem/client`:** `websocketTransport` drops a malformed server frame and reports it through `onError` instead of throwing in the socket's event handler. It also caps its outbound queue at `maxPendingFrames` (default 1,000): `send` throws once that many frames are waiting for the socket.

### Patch Changes

- 3200d6e: Packages resolve correct type declarations for both `import` and `require` consumers, and export `./package.json`. A consumer emitting declarations can export their own `defineApp(...)` result (the store type is now the named `BoundResourceStore`). `@praxem/redis` takes `ioredis` 5 or 6 as a peer dependency and accepts either major's client; `redisOptions` no longer passes `replyMapping`, because the stores parse RESP2 replies.
