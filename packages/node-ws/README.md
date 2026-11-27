# @noda/node-ws

Attaches a Noda runtime's WebSocket endpoint (`/_ai` by default) to a Node HTTP server: upgrade handling, socket sessions and backplane fan-out.

```bash
pnpm add @noda/node-ws
```

```ts
import { attachNodeSockets } from '@noda/node-ws'

attachNodeSockets(noda).attach(server)
```

Node only. Apache-2.0. Part of [Noda](https://github.com/Seraa-AI/noda#readme).
