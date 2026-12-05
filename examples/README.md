# Examples

One small app, a list of notes that updates live across tabs, served by each host Praxem supports.
The app is the same everywhere ([`shared`](./shared): one plugin, one React view); only the
integration differs, and each example's README says which files carry it.

| Example                              | Host                                     | Dev | Production       |
| ------------------------------------ | ---------------------------------------- | --- | ---------------- |
| [`vite-react`](./vite-react)         | `vite dev`, via `@praxem/vite`           | yes | use another host |
| [`express`](./express)               | Express, via `praxemExpress`             | yes | `pnpm start`     |
| [`nest`](./nest)                     | NestJS, via `@praxem/nest`               | yes | `pnpm start`     |
| [`tanstack-start`](./tanstack-start) | TanStack Start, `@praxem/tanstack-start` | yes | `srvx serve`     |

```sh
pnpm install
pnpm build                       # the packages the examples import
pnpm --filter example-express dev
```

Everything runs in memory, so nothing needs installing. A deployment passes `storage: redis(url)`
from `@praxem/redis` to `createPraxem`.

The Express and Nest examples have tests that call the app through `@praxem/client`'s own transport;
they run with the repository's tests.
