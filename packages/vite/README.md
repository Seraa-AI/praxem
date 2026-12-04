# @praxem/vite

Run a Noda app inside `vite dev`: the runtime starts and stops with the dev server, its HTTP routes
can be mounted on it, and the WebSocket upgrade for `/_ai` is taken from the same server Vite's hot
reload uses.

```ts
// vite.config.ts
import { noda } from '@praxem/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    noda({
      // Called when the dev server starts, so `vite build` never builds a runtime.
      noda: async () => (await import('./src/server/noda')).noda,
      // Serve the routes from the dev server. Match `createNoda({ prefix })`.
      mount: '/api',
      // Optional: seed data once the runtime is up.
      onStart: async (noda) => seed(noda),
    }),
  ],
})
```

## With a framework that serves the routes

TanStack Start (and similar) serve Noda's HTTP surface from a server route, so leave `mount` out.
The plugin then only takes the socket upgrade, which no route can:

```ts
plugins: [noda({ noda }), tanstackStart(), viteReact()]
```

## Options

| Option    | Default      | Meaning                                                                 |
| --------- | ------------ | ----------------------------------------------------------------------- |
| `noda`    | required     | The runtime, or a function returning it (called when the server starts) |
| `mount`   | not mounted  | Path to serve Noda's HTTP routes under                                  |
| `role`    | `'combined'` | `'combined'` serves and runs local jobs; `'server'` only serves         |
| `onStart` |              | Runs after the runtime starts, before the first request                 |
| `sockets` |              | Passed to `attachNodeSockets`: path, frame limits, session revalidation |

Development only. In production, mount the same runtime with `@praxem/node-ws` (`createNodeMiddleware`
and `attachNodeSockets`), `noda.mount` for a fetch-style server entry, or `@praxem/nest`.
