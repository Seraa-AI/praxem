# TanStack Start

Praxem in a TanStack Start app, in development and in production.

```sh
pnpm --filter example-tanstack-start dev     # http://localhost:3034
pnpm --filter example-tanstack-start build
pnpm --filter example-tanstack-start start   # production, on srvx, socket included
```

Four small files carry the integration:

| File                   | Does                                                             |
| ---------------------- | ---------------------------------------------------------------- |
| `src/server/praxem.ts` | the runtime, one per process                                     |
| `src/routes/api.$.tsx` | serves Praxem's HTTP routes as a Start server route              |
| `src/server.ts`        | `praxemStart`: opens the runtime and serves `/_ai` in production |
| `vite.config.ts`       | `@praxem/vite`: serves `/_ai` in development                     |

Start's server entry is fetch-style and never sees a WebSocket upgrade, so without `praxemStart` a
deployed app serves the API and no socket. `praxemStart` adds a srvx plugin to the entry's default
export, and `srvx serve` attaches it to the server running the build.

The notes app lives in `examples/shared` and is identical in every example.
