# @praxem/tanstack-start

Serve a Noda runtime from a TanStack Start app, in production as well as in development.

```bash
pnpm add @praxem/tanstack-start @praxem/core
pnpm add -D @praxem/vite
```

Three files. The runtime is the same object in all of them.

**HTTP**: a server route, so Start's router serves Noda's routes.

```tsx
// src/routes/api.$.tsx
import { createFileRoute } from '@tanstack/react-router'
import { noda } from '../server/noda'

export const Route = createFileRoute('/api/$')({
  server: { handlers: { GET: noda.routes.GET, POST: noda.routes.POST } },
})
```

**Production**: the server entry. `nodaStart` opens the runtime, closes it on SIGTERM and SIGINT, and
adds a srvx plugin that takes the WebSocket upgrade for `/_ai`.

```ts
// src/server.ts
import handler, { createServerEntry } from '@tanstack/react-start/server-entry'
import { nodaStart } from '@praxem/tanstack-start'
import { noda } from './server/noda'

export default await nodaStart(noda, createServerEntry({ fetch: handler.fetch }))
```

Run the build with srvx, as Start's Node output is run:

```bash
srvx serve --prod --static=../client --entry=dist/server/server.js
```

**Development**: `vite dev` uses the Vite plugin for the upgrade (no `mount`, since the route serves
HTTP):

```ts
// vite.config.ts
import { noda } from '@praxem/vite'
plugins: [
  noda({ noda: () => import('./src/server/noda').then((m) => m.noda) }),
  tanstackStart(),
  viteReact(),
]
```

## Why a package

Start's server entry is fetch-style: a request in, a response out. A WebSocket upgrade never reaches
it, so without this a deployed Start app serves Noda's HTTP routes and no socket, and live updates do
not arrive. srvx, which runs Start's Node build, takes `plugins` from the entry's default export;
`nodaStart` uses that to attach the socket to the server that serves the app, with the runtime the
build bundled.

Node (srvx) deployments. Serverless targets that cannot hold a socket open need a separate realtime
host. Apache-2.0. Part of [Noda](https://github.com/Seraa-AI/noda#readme).
