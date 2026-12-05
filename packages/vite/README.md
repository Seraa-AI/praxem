# @praxem/vite

Run a Praxem app inside `vite dev`: the runtime starts and stops with the dev server, its HTTP routes
can be mounted on it, and the WebSocket upgrade for `/_ai` is taken from the same server Vite's hot
reload uses.

```ts
// vite.config.ts
import { praxem } from '@praxem/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    praxem({
      // Called when the dev server starts, so `vite build` never builds a runtime.
      praxem: async () => (await import('./src/server/praxem')).praxem,
      // Serve the routes from the dev server. Match `createPraxem({ prefix })`.
      mount: '/api',
      // Optional: seed data once the runtime is up.
      onStart: async (praxem) => seed(praxem),
    }),
  ],
})
```

## With a framework that serves the routes

TanStack Start (and similar) serve Praxem's HTTP surface from a server route, so leave `mount` out.
The plugin then only takes the socket upgrade, which no route can:

```ts
plugins: [praxem({ praxem }), tanstackStart(), viteReact()]
```

## Options

| Option    | Default      | Meaning                                                                 |
| --------- | ------------ | ----------------------------------------------------------------------- |
| `praxem`  | required     | The runtime, or a function returning it (called when the server starts) |
| `mount`   | not mounted  | Path to serve Praxem's HTTP routes under                                |
| `role`    | `'combined'` | `'combined'` serves and runs local jobs; `'server'` only serves         |
| `onStart` |              | Runs after the runtime starts, before the first request                 |
| `sockets` |              | Passed to `attachNodeSockets`: path, frame limits, session revalidation |

Development only. In production, mount the same runtime with `@praxem/node-ws` (`createNodeMiddleware`
and `attachNodeSockets`), `praxem.mount` for a fetch-style server entry, or `@praxem/nest`.
