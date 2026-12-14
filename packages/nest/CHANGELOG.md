# @praxem/nest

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

- 934379e: `PraxemModule.forRootAsync({ imports, inject, useFactory })` builds the runtime from the application's own providers, such as its database client or the keys it verifies tokens with. There is then one client for the whole application, and a test that overrides one of those providers changes the runtime with it. `forRoot` is unchanged.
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

- 30078a7: New package: `NodaModule.forRoot({ noda })` serves a Noda runtime from a NestJS app (Express
  platform), takes the socket upgrade on Nest's HTTP server, ties the runtime's lifecycle to the
  module, and exports it as `NODA` for injection.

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
