# @praxem/redis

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

- dc2fc86: First published release. Actions, resources, threads and typed parts in `@praxem/core`; the wire contract in `@praxem/protocol`; a typed client with a normalized, version-guarded cache in `@praxem/client` and its React bindings in `@praxem/react`; Node socket handling in `@praxem/node-ws`; and Redis storage — thread log, backplane, outbox and idempotency claims — in `@praxem/redis`.
- d9d0e8e: A long thread is replayed a page at a time.

  - **`ThreadStore.readFrom(threadId, cursor?, limit?)`** takes a limit. A store that ignores it is slower, not wrong: the replay asks again from the last cursor until a page comes back short. The memory and Redis stores honour it (`XRANGE … COUNT`).
  - **The session replays in pages of 1,000**, yielding between pages and stopping if the socket closes. Reading a thread whole held all of it for every join: a 100,000-event thread was about 99 MB of peak heap per joiner on Redis, now about 53 MB, with no page held after it is sent.
  - **The memory store finds a cursor by binary search** rather than filtering the whole log, so paging does not make a replay quadratic.

### Patch Changes

- 3200d6e: Packages resolve correct type declarations for both `import` and `require` consumers, and export `./package.json`. A consumer emitting declarations can export their own `defineApp(...)` result (the store type is now the named `BoundResourceStore`). `@praxem/redis` takes `ioredis` 5 or 6 as a peer dependency and accepts either major's client; `redisOptions` no longer passes `replyMapping`, because the stores parse RESP2 replies.
- 7c17088: Recovery after a failure reports what actually happened.

  - **A failed commit no longer leaves a successful outcome behind.** `complete` records an idempotency outcome inside the invocation's transaction. When the commit then failed, `release` refused to remove a completed claim, so a retry with the same request key returned success for work that had rolled back. `IdempotencyStore.release` now removes the attempt's claim whether or not it completed. The token check still stops a superseded attempt from touching a newer one. A custom store must follow the new contract. A store that joins the transaction has no remaining window; Redis keeps one if the process dies mid-failure (see `TODO.md`).
  - **Rejoining after an expired cursor keeps the replayed history.** The server sends the whole thread, then `topic.ready` with `resume: 'expired'`, and the client used to empty the thread on `ready`, discarding what it had just received. The client now records the events replayed since it sent the join and, on an expired `ready`, rebuilds the thread from them.
  - **Thread frames apply in arrival order.** A part whose schema validates asynchronously could land after a later text delta that appends to it, losing the delta, and `topic.ready` could be handled before the replay it ends. Frames for a thread are now applied through one queue, which a `reset` invalidates.

- bc3eec9: The outbox can join the invocation's transaction. `Outbox.append(records, tx)` takes the handle,
  and an outbox that declares `transactional: true` writes inside it, so an action's projections and
  the jobs it scheduled commit with its writes and roll back with them. The dispatcher (the projection
  worker) now hands job records to their runners under the key they were scheduled with, so a job
  enqueued twice after a crash is one job. Outboxes that cannot join (memory, Redis) keep the previous
  behaviour: intent recorded after the fact, jobs queued after the commit.

  New: `OutboxRecord`, `JobRecord`, `isJobRecord`, `parseOutboxRecord` for adapters, and
  `createMemoryTransactionalOutbox()` for tests and in-memory apps. The Redis outbox parses stored
  records with `parseOutboxRecord` instead of casting them.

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
