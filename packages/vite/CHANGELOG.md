# @praxem/vite

## 0.8.0

### Patch Changes

- @praxem/node-ws@0.8.0
- @praxem/core@0.8.0

## 0.7.0

### Patch Changes

- @praxem/node-ws@0.7.0
- @praxem/core@0.7.0

## 0.6.1

### Patch Changes

- Updated dependencies [d87c9fd]
  - @praxem/node-ws@0.6.1
  - @praxem/core@0.6.1

## 0.6.0

### Patch Changes

- 9158709: `praxem({ praxem, onStart })` is generic in the app, so `onStart` is handed the runtime as typed as the one passed in, its runners included, and can pass it to code typed by that app.
- Updated dependencies [eabe728]
- Updated dependencies [de11a99]
- Updated dependencies [4a40e2c]
- Updated dependencies [9158709]
- Updated dependencies [c15996d]
- Updated dependencies [9ab2158]
  - @praxem/core@0.6.0
  - @praxem/node-ws@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies [0c7286f]
- Updated dependencies [4129819]
  - @praxem/core@0.5.0
  - @praxem/node-ws@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies [e529b47]
- Updated dependencies [e723b24]
  - @praxem/core@0.4.0
  - @praxem/node-ws@0.4.0

## 0.3.1

### Patch Changes

- @praxem/core@0.3.1
- @praxem/node-ws@0.3.1

## 0.3.0

### Patch Changes

- Updated dependencies [c525588]
- Updated dependencies [72a11b9]
- Updated dependencies [f590535]
- Updated dependencies [ea79db7]
- Updated dependencies [3ed6c8e]
- Updated dependencies [cdbce09]
  - @praxem/core@0.3.0
  - @praxem/node-ws@0.3.0

## 0.2.0

### Minor Changes

- f9d07b0: After a dev server restart, HTTP and sockets use the same, current runtime. Vite starts the new server before it closes the old one. The plugin used to attach sockets to the previous runtime, which the old server then closed: live updates stopped ("Connection is closed"), while HTTP moved to a fresh runtime. The plugin now closes the previous runtime before building the next. Pass `praxem` as a function so each restart builds from the edited code. A runtime passed directly is refused on restart with a message saying so.

  `createPraxem` also warns (`runtime.stale-app`), naming the missing actions, when it hands back a cached runtime built from an earlier version of the app, instead of letting those actions fail as a bare 500.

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
  - @praxem/node-ws@0.2.0

## 0.1.0

### Minor Changes

- 0b4b812: New package: a Vite dev-server plugin that starts and closes a Noda runtime with `vite dev`, can
  mount its HTTP routes, and takes the WebSocket upgrade. Replaces the plugin each app copied.

### Patch Changes

- Updated dependencies [88eb05f]
- Updated dependencies [42d4fad]
- Updated dependencies [8fbb036]
- Updated dependencies [809f396]
- Updated dependencies [c07e715]
- Updated dependencies [4f27368]
- Updated dependencies [6bd14f6]
- Updated dependencies [d44758e]
- Updated dependencies [6ff03f3]
- Updated dependencies [48ecbbd]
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
  - @praxem/node-ws@0.1.0
