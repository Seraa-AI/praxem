# @praxem/react

## 0.8.0

### Minor Changes

- 52ef9e1: Report failed actions once. `createClient({ onActionError })` is called for every action call that fails, with the error and the action and input, and the call still throws. A caller that words its own message passes `handled: true`, or uses `.result()`, now on every caller, which resolves to `{ ok: true, data }` or `{ ok: false, error }` instead of throwing. Neither is reported, nor is a call its own `signal` aborted or one a principal change overtook, whether it failed or came back after. Reads (`useRead`, collections) keep their own `error`. An error that isn't an `Error` arrives wrapped, with the original as `cause`. `useAction` gains `run(input, { handled: true })` and `result(input)`. New exported type: `ActionResult`.

  Breaking: `ActionCaller` is now an interface with a `result` method, and `UseActionResult` has a required `result`, so a function or a hook result built by hand (a test mock of `useAction`, say) needs one.

### Patch Changes

- Updated dependencies [52ef9e1]
  - @praxem/client@0.8.0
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

- 430eccd: Reads can wait: `useRead(action, input, { enabled })` and `useCollection(name, source, { enabled })`. With `enabled: false` nothing is read and nothing is `isLoading`, and the read starts when `enabled` turns `true`. A held-back `useRead` opens no read at all, so an input that isn't ready is never sent. A held-back `useCollection` doesn't watch its name either, and shows what the cache holds when it renders. Turning `enabled` on is `isLoading` from that render on, with no moment of "no items". This replaces hand-built memoized read handles. New exported type: `UseReadOptions`.
- Updated dependencies [8fc0af4]
- Updated dependencies [5017eb2]
  - @praxem/client@0.7.0
  - @praxem/core@0.7.0
  - @praxem/protocol@0.7.0

## 0.6.1

### Patch Changes

- @praxem/core@0.6.1
- @praxem/protocol@0.6.1
- @praxem/client@0.6.1

## 0.6.0

### Patch Changes

- Updated dependencies [eabe728]
- Updated dependencies [de11a99]
- Updated dependencies [4a40e2c]
- Updated dependencies [9158709]
- Updated dependencies [c15996d]
- Updated dependencies [9ab2158]
  - @praxem/core@0.6.0
  - @praxem/client@0.6.0
  - @praxem/protocol@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies [0c7286f]
- Updated dependencies [4129819]
  - @praxem/core@0.5.0
  - @praxem/client@0.5.0
  - @praxem/protocol@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies [e529b47]
- Updated dependencies [e723b24]
  - @praxem/core@0.4.0
  - @praxem/client@0.4.0
  - @praxem/protocol@0.4.0

## 0.3.1

### Patch Changes

- @praxem/core@0.3.1
- @praxem/protocol@0.3.1
- @praxem/client@0.3.1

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
  - @praxem/client@0.3.0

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
  - @praxem/client@0.2.0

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
- dc2fc86: First published release. Actions, resources, threads and typed parts in `@praxem/core`; the wire contract in `@praxem/protocol`; a typed client with a normalized, version-guarded cache in `@praxem/client` and its React bindings in `@praxem/react`; Node socket handling in `@praxem/node-ws`; and Redis storage — thread log, backplane, outbox and idempotency claims — in `@praxem/redis`.
- e67366d: Optimistic updates. Pass `optimistic` to an action call — `client.actions.todos.complete(input, { optimistic })` or `useAction(...).run(input, { optimistic })` — with a function that predicts the action's effect on cached records: `view.update(type, id, (current) => next)` or `view.remove(type, id)`, typed by resource. The prediction is an overlay over the canonical record and is removed when the call settles, after the server's changes on success, so nothing flickers back. `cache.isOptimistic(ref)` says whether a record is showing a prediction. Optimistic creation is not supported.

  `definePlugin` keeps a plugin's literal id when it is written inline in `defineApp({ plugins: [...] })`; it was widened to `string`, which turned every action id into `${string}.key` and untyped `client.actions.<plugin>.<action>`.

- 9be9308: `useResource`, `useResourceState` and `useCollection` take `select` (and optionally `equal`): a
  component reads part of a record or a derived view of a list, and renders only when that part
  changes. Selections are compared one level deep by default.
- fdaf6d9: `useResourceState` tells a record's loading, missing and failed states apart.

  `useResource` returns the record or `undefined`, which leaves a view unable to tell "still loading" from "deleted or not yours" from "the read failed". `useResourceState` (also on `createNodaHooks`) takes the same input and returns `{ data, isLoading, isMissing, error, isStale }`. `isMissing` means a read completed and found nothing, and it does not retrigger the read. `useResource` is unchanged and now delegates to it.

### Patch Changes

- 3200d6e: Packages resolve correct type declarations for both `import` and `require` consumers, and export `./package.json`. A consumer emitting declarations can export their own `defineApp(...)` result (the store type is now the named `BoundResourceStore`). `@praxem/redis` takes `ioredis` 5 or 6 as a peer dependency and accepts either major's client; `redisOptions` no longer passes `replyMapping`, because the stores parse RESP2 replies.
- 2a026c9: A response that crosses `client.reset()` is neither written to the cache nor returned to the caller,
  for discovery (`resources.list`, `resources.resolve`) as well as action calls. Discovery used to
  write it, so the previous principal's record reappeared in the emptied cache; an action call used to
  resolve with it. Both now reject with `ClientResetError`. `useResourceState` treats that as a cue to
  read again for the new principal, not as a failure.
- Updated dependencies [88eb05f]
- Updated dependencies [42d4fad]
- Updated dependencies [8fbb036]
- Updated dependencies [809f396]
- Updated dependencies [c07e715]
- Updated dependencies [4f27368]
- Updated dependencies [549cfc4]
- Updated dependencies [6bd14f6]
- Updated dependencies [de5b2df]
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
- Updated dependencies [cf389a7]
- Updated dependencies [e67366d]
- Updated dependencies [3200d6e]
- Updated dependencies [d9d0e8e]
- Updated dependencies [d181d24]
- Updated dependencies [ffe9666]
- Updated dependencies [f27e8d7]
- Updated dependencies [7c17088]
- Updated dependencies [2a026c9]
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
  - @praxem/client@0.1.0
  - @praxem/protocol@0.1.0
