# @praxem/node-ws

Attaches a Praxem runtime's WebSocket endpoint (`/_ai` by default) to a Node HTTP server: upgrade handling, socket sessions and backplane fan-out.

```bash
pnpm add @praxem/node-ws
```

```ts
import { attachNodeSockets } from '@praxem/node-ws'

attachNodeSockets(praxem).attach(server)
```

## Express

```ts
import express from 'express'
import { praxemExpress } from '@praxem/node-ws'

const app = express()
const api = praxemExpress(praxem) // prefix '/api', as createPraxem's default
app.use(api.prefix, api.routes)

await praxem.startCombined()
api.attach(app.listen(3000)) // the socket upgrade; closes Praxem with the server
```

It works after `express.json()` and other body parsers: a body they already parsed is used as it is,
and `@praxem/client` sends no body at all for an action without input, which a strict JSON parser
would otherwise refuse as a top-level `null`. A caller of your own should do the same: no body, or a
JSON object, never a bare `null`.
`api.routes` is ordinary `(req, res, next)` middleware, so Connect, Polka and similar hosts take it
too. For any other Node server, `createNodeMiddleware(praxem.handler, { prefix })` and
`attachNodeSockets(praxem).attach(server)` are the two pieces it combines.

Node only. Apache-2.0. Part of [Praxem](https://github.com/Seraa-AI/praxem#readme).
