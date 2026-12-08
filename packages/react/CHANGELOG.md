# @praxem/react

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
