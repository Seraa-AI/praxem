# @praxem/client

## 0.8.0

### Minor Changes

- 52ef9e1: Report failed actions once. `createClient({ onActionError })` is called for every action call that fails, with the error and the action and input, and the call still throws. A caller that words its own message passes `handled: true`, or uses `.result()`, now on every caller, which resolves to `{ ok: true, data }` or `{ ok: false, error }` instead of throwing. Neither is reported, nor is a call its own `signal` aborted or one a principal change overtook, whether it failed or came back after. Reads (`useRead`, collections) keep their own `error`. An error that isn't an `Error` arrives wrapped, with the original as `cause`. `useAction` gains `run(input, { handled: true })` and `result(input)`. New exported type: `ActionResult`.

  Breaking: `ActionCaller` is now an interface with a `result` method, and `UseActionResult` has a required `result`, so a function or a hook result built by hand (a test mock of `useAction`, say) needs one.

### Patch Changes

- @praxem/core@0.8.0
- @praxem/protocol@0.8.0

## 0.7.0

### Minor Changes

- 5017eb2: One name per state across the hooks and the client.

  - `isLoading` means nothing to show yet, everywhere. `useCollection`'s `isLoading` is now false while a list is showing, which it wasn't before.
  - `isRefreshing` means data is showing while a fresh read is on its way. It replaces `useCollection`'s `isPending`, and is new on `useRead`.
  - `isPending` stays only on `useAction`, for a call in flight.
  - `client.read(...).get()` returns `{ data, error, isLoading, isRefreshing }`, in place of `loading`. A retry after a failed first read is `isLoading`, since nothing is showing.
  - `useCollection`'s `isRefreshing` is true only while a read is on its way or owed: not after a failed re-read, nor under `cache-only`.

  Breaking: rename `useCollection(...).isPending` to `isRefreshing`, and a read state's `loading` to `isLoading`. Code that read `useCollection`'s `isLoading` as "a read is in flight" should check `isLoading || isRefreshing`.

### Patch Changes

- 8fc0af4: `httpTransport` signs requests the way the socket does. `token` is a supplier asked on every request and sent as `Authorization: Bearer <token>`: nothing for a guest, and a supplier that throws fails the call as `unauthorized` without sending it. `credentials` is fetch's own option, sent only when set, so fetch's default applies otherwise and a `fetch` wrapper that sets it keeps working. One `token` function (the new `TokenSupplier` type) can sign both transports, and wrapping `fetch` to add a header is no longer needed. A header named in `headers`, in any case, replaces the token's.
  - @praxem/core@0.7.0
  - @praxem/protocol@0.7.0

## 0.6.1

### Patch Changes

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

### Minor Changes

- c525588: A read computed from many records, such as a total, can now update live. Declare what it depends on with `dependsOn`: a resource type, meaning any record of it in the caller's organization, or a collection, as a list or a function of the input. `useRead(action, input)` in React, or `client.read` outside it, shows the result and reads it again when any of those change, in this tab or another. Changes that arrive while a read is in flight cause one more read, not one each.

  Every write now also publishes one `type.changed` frame per resource type it touched, to that type's topic in the writer's organization. It carries no record. Watching it is allowed to whoever may list the type in that organization. `runtime.announce` takes an `orgId` on a resource to do the same for a change made outside an action. A live read sends `praxem-read-only: 1`, and the runtime refuses anything but a read for it (`InvokeOptions.readOnly`), so a mutation passed to `useRead` never runs. A custom `HttpTransport` forwards the new `readOnly` call option as that header, and an API served cross-origin with an explicit `Access-Control-Allow-Headers` list must allow it.

  Breaking:

  - A custom `TopicScheme` needs `type(orgId, type)` and `typeOf(topic)`. The default scheme uses `changes/<type>/<orgId>`; an app topic of that shape whose type isn't a declared resource still reaches the app's own definition.
  - A `dependsOn` list naming neither a resource type nor an owned collection, or set on an action that isn't a read, is refused when the runtime is created. A name returned by a `dependsOn` function is checked when the read runs.
  - `ServerFrame` has a new `type.changed` member, so an exhaustive `switch` over it needs a case.

- 3ed6c8e: Server-only actions are left out of a client's types. An action declared `exposure: 'server'` keeps that in its type, so `client.actions`, `client.can`, the hooks from `createPraxemHooks` (`useAction`, `useCan`, `useCollection`) and the standalone `useAction` no longer offer it. The standalone `useCan` and `useCollection` take any string, as before.

  Code that named a server-only action through a client stops compiling. A call already failed with `not_found`, and `can`/`useCan` already answered `false`, so remove them; a test that checks the server refuses one keeps the call under `@ts-expect-error`. An action whose type arguments are written out isn't certainly server-only by type, so a client keeps it and the server still refuses it.

  `createCaller` and `ctx.invoke` still see every action. `ClientActionsOf<App>` is the filter, exported for code that types its own client.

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

- 549cfc4: Cache policies.

  - **Pagination.** A collection whose action returns `{ items, nextCursor? }` takes `paginated: true`; `fetchMore()` appends the next page (skipping identities already held) and `hasMore()` says whether there is one. `refetch()` reads the first page again and replaces the list.
  - **`client.reset()`** for a change of principal (sign-out, organization switch): empties the cache, thread state and resume cursors, discards any response that left before it, and reconnects the socket so the session is the new principal.
  - **Reconnects** mark everything stale so watched records and lists read again, since projections published while the socket was down never arrived. Opt out with `createClient({ refetchOnReconnect: false })`.
  - **`useCollection` fetch policies**: `cache-and-network` (default), `cache-first`, `cache-only`. It also returns `fetchMore`, `hasMore` and `isFetchingMore`.
  - **Breaking:** `createNodaHooks().useCollection` infers the entry type from the action (`Item[]`, or `{ items: Item[] }`), checks `input` against it, and refuses actions that return neither. Remove a hand-written type argument — `useCollection<Todo>('todos', …)` becomes `useCollection('todos', …)` — and give the action an `output` schema if its result is untyped.
  - `websocketTransport({ WebSocketImpl })` accepts any `WebSocketLike`, not only the browser's class.

- de5b2df: The client reads what its caller may do: `client.manifest()`, `client.can(actionId)` and, in React,
  a typed `useCan(actionId)` from `createNodaHooks`. The guard-filtered manifest is read once per
  principal and forgotten on `reset()`. `HttpTransport` gains an optional `manifest()`, which
  `httpTransport` implements.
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

- e67366d: Optimistic updates. Pass `optimistic` to an action call — `client.actions.todos.complete(input, { optimistic })` or `useAction(...).run(input, { optimistic })` — with a function that predicts the action's effect on cached records: `view.update(type, id, (current) => next)` or `view.remove(type, id)`, typed by resource. The prediction is an overlay over the canonical record and is removed when the call settles, after the server's changes on success, so nothing flickers back. `cache.isOptimistic(ref)` says whether a record is showing a prediction. Optimistic creation is not supported.

  `definePlugin` keeps a plugin's literal id when it is written inline in `defineApp({ plugins: [...] })`; it was widened to `string`, which turned every action id into `${string}.key` and untyped `client.actions.<plugin>.<action>`.

- d181d24: A resource can be declared `perViewer`: its `resolve` computes fields from who is asking, or leaves
  out what they may not see. Such a record is never broadcast. A change to it reaches watchers as
  `resource.invalidated`, and reaches the action's caller as an `invalidated` change. The action's
  output isn't lifted into the cache, and a list entry that would carry it becomes a list
  invalidation. Each client reads it again as itself. `WireChange` gains the `invalidated` kind, and
  the client marks the record stale when it sees one.
- 2a026c9: A response that crosses `client.reset()` is neither written to the cache nor returned to the caller,
  for discovery (`resources.list`, `resources.resolve`) as well as action calls. Discovery used to
  write it, so the previous principal's record reappeared in the emptied cache; an action call used to
  resolve with it. Both now reject with `ClientResetError`. `useResourceState` treats that as a cue to
  read again for the new principal, not as a failure.
- ea5c114: Live sockets can be re-checked after access changes.

  - **`Session.revalidate(principal?)`** re-runs the join check for every topic a socket holds, optionally as an updated identity. It waits for joins still in flight first. Each topic now refused is unsubscribed and the client is sent a `forbidden` error naming it. A check that cannot answer refuses.
  - **`attachNodeSockets({ validateSession, revalidateEveryMs })`**: the host's policy, asked on a timer (default one minute) and on demand. `false` ends the socket (4401) after telling the client. A principal carries on as that identity. `true` carries on. `adapter.revalidate({ orgId?, userId? })` re-checks this process's matching sockets.
  - **`runtime.revalidateSessions({ orgId?, userId? })`** broadcasts a `sessions.revalidate` control message, so every process re-checks its matching sockets.
  - **`@praxem/client`** forgets what it held for a topic it is refused: the record (without a tombstone, so it can return if access does), the list (back to unread) or the thread.
  - **Breaking:** `TopicScheme` gains `sessionControl()`. `ControlMessage` gains `sessions.revalidate`. `isControlMessage` and `isClientBound` are the one place that decides what a session may forward, replacing a check that only knew `thread.cancel`.

- 9e98593: A write between a read and a subscription is no longer missed.

  - **A resource join sends the record's current value** (`resource.updated`, read as the joiner) before `topic.ready`, inside the same buffered boundary threads use. A write that landed after the client's HTTP read and before its subscription now arrives, instead of being missed until the next change. The client's version guard orders it against live frames that raced the join.
  - **A list read waits for its topic's join to be acknowledged** when a join is in flight: subscribe, then read. It proceeds as soon as the join is acknowledged, refused, or its socket closes, and in any case within three seconds. With no join in flight it does not wait at all.
  - `TopicManager.whenJoined(topic)` and `settle(topic?)` are new.

- 455f8e6: Frames are checked on the wire, and every buffer has a ceiling.

  - **`@praxem/protocol`:** `decodeClientFrame` and `decodeServerFrame` now validate structure and return a typed frame instead of casting. They throw `FrameError` (`code: 'bad_request'`), whose message names the problem without echoing the input. Client frames are refused above `MAX_CLIENT_FRAME_BYTES` (1 MiB) before parsing, and their strings and part lists are length-bounded. `isClientFrame`, `isServerFrame`, `clientFrameProblem` and `serverFrameProblem` are exported.
  - **Breaking:** a new `ErrorCode`, `'overloaded'` (HTTP 503, retryable), for a peer that is not keeping up. Exhaustive switches over `ErrorCode` need a case for it.
  - **`@praxem/core`:** a session holds at most `maxHeldFrames` (default 10,000) live frames while a join replays. Past that, the join is refused with `overloaded` and `SessionOptions.overloaded` is called, so the transport can drop the connection.
  - **`@praxem/node-ws`:** `maxFrameBytes` (enforced as the socket's `maxPayload`, close 1009), `maxBufferedBytes` (default 8 MiB of unsent data before the client is dropped with 1013), and `maxHeldFrames`. A malformed frame is answered with `bad_request` and the reason, rather than reported as a server fault.
  - **`@praxem/client`:** `websocketTransport` drops a malformed server frame and reports it through `onError` instead of throwing in the socket's event handler. It also caps its outbound queue at `maxPendingFrames` (default 1,000): `send` throws once that many frames are waiting for the socket.

### Patch Changes

- cf389a7: A call to an action without input sends no body, instead of `null`. The server reads both the same
  way, but a strict JSON body parser in front of it (`express.json()`, Nest's default) refused a
  top-level `null` with a 400 before Noda saw the request.
- 3200d6e: Packages resolve correct type declarations for both `import` and `require` consumers, and export `./package.json`. A consumer emitting declarations can export their own `defineApp(...)` result (the store type is now the named `BoundResourceStore`). `@praxem/redis` takes `ioredis` 5 or 6 as a peer dependency and accepts either major's client; `redisOptions` no longer passes `replyMapping`, because the stores parse RESP2 replies.
- 7c17088: Recovery after a failure reports what actually happened.

  - **A failed commit no longer leaves a successful outcome behind.** `complete` records an idempotency outcome inside the invocation's transaction. When the commit then failed, `release` refused to remove a completed claim, so a retry with the same request key returned success for work that had rolled back. `IdempotencyStore.release` now removes the attempt's claim whether or not it completed. The token check still stops a superseded attempt from touching a newer one. A custom store must follow the new contract. A store that joins the transaction has no remaining window; Redis keeps one if the process dies mid-failure (see `TODO.md`).
  - **Rejoining after an expired cursor keeps the replayed history.** The server sends the whole thread, then `topic.ready` with `resume: 'expired'`, and the client used to empty the thread on `ready`, discarding what it had just received. The client now records the events replayed since it sent the join and, on an expired `ready`, rebuilds the thread from them.
  - **Thread frames apply in arrival order.** A part whose schema validates asynchronously could land after a later text delta that appends to it, losing the delta, and `topic.ready` could be handled before the replay it ends. Frames for a thread are now applied through one queue, which a `reset` invalidates.

- a060313: `createCaller<App>(runtime, principal, { surface? })` lets server code call actions with the same
  tree a client has: `caller.actions.notes.create(input)`, or `caller.actions['notes.create']`, typed
  by the app. It's for code that isn't an action, such as a socket gateway, a queue processor or an
  agent's tools. Each call meets the same guards, validation and transaction as any other, and
  `surface: 'agent'` applies agent-only guards.

  Fixed in the client: awaiting a plugin's node, `await client.actions.notes`, called `notes.then` as
  an action and never settled. The client's action tree is now built without a type assertion.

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
