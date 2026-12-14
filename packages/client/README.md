# @praxem/client

A typed client for a Praxem app: actions inferred from the app type, a normalized cache keyed by resource identity and version, collections that refetch when the server invalidates them, and live updates over one WebSocket.

```bash
pnpm add @praxem/client
```

```ts
import { createClient, httpTransport, websocketTransport } from '@praxem/client'
import type { App } from './server' // a type-only import: no server code reaches the bundle

const client = createClient<App>({
  http: httpTransport('/api', { token: () => auth.getAccessToken() }),
  // `token` is optional: for an app that authenticates with bearer tokens.
  realtime: websocketTransport('/_ai', { token: () => auth.getAccessToken() }),
})

await client.actions.todos.create({ title: 'Buy milk' })
```

Browser-safe. Apache-2.0. Part of [Praxem](https://github.com/Seraa-AI/praxem#readme).
