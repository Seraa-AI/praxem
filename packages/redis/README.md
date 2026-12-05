# @praxem/redis

Redis-backed storage for a Praxem runtime: the thread log, the cross-process backplane, the projection outbox and idempotency claims.

```bash
pnpm add @praxem/redis ioredis
```

```ts
import { redis } from '@praxem/redis'

createPraxem({ app, storage: redis(process.env.REDIS_URL ?? null) })
```

`null` is in memory and says so at boot; a URL is Redis. There is no third state where half of it is durable. Pass your own ioredis client instead of a URL to share a connection; Praxem leaves a client it did not open open.

`ioredis` 5 or 6 is a peer dependency. Node only. Apache-2.0. Part of [Praxem](https://github.com/Seraa-AI/praxem#readme).
