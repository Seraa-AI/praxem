# @praxem/nest

Serve a Praxem runtime from a NestJS application: its routes under a prefix, its WebSocket upgrade on
Nest's HTTP server, and its lifecycle tied to the module's.

```bash
pnpm add @praxem/nest @praxem/core
```

```ts
// app.module.ts
import { Module } from '@nestjs/common'
import { PraxemModule } from '@praxem/nest'
import { praxem } from './praxem' // createPraxem({ app, storage, ... })

@Module({ imports: [PraxemModule.forRoot({ praxem })] })
export class AppModule {}
```

That is all: `POST /api/actions/:id`, discovery and the rest are served, `/_ai` takes sockets, and the
runtime starts with the module and closes on `app.close()`. Nest's JSON body parser can stay on;
Praxem reads the body it already parsed.

## Building the runtime from your providers

When the runtime needs something the application already provides, such as its database client or
the keys it verifies tokens with, build it with `forRootAsync`:

```ts
@Module({
  imports: [
    PraxemModule.forRootAsync({
      imports: [DatabaseModule],
      inject: [PrismaService],
      useFactory: (prisma: PrismaService) => createPraxem({ app: app(prisma), storage }),
    }),
  ],
})
export class AppModule {}
```

There is then one client for the whole application, and a test that overrides one of those
providers changes the runtime with it. `prefix`, `role` and `sockets` are taken as in `forRoot`.

## Calling Praxem from your own providers

The runtime is exported as `PRAXEM`, so a controller or service can invoke actions directly, through
the same guards as every other caller:

```ts
import { Inject, Injectable } from '@nestjs/common'
import { PRAXEM } from '@praxem/nest'
import { createCaller, type Praxem, type Principal } from '@praxem/core'
import type { App } from './app'

@Injectable()
export class Billing {
  constructor(@Inject(PRAXEM) private readonly praxem: Praxem) {}

  close(invoiceId: string, principal: Principal) {
    return createCaller<App>(this.praxem.runtime, principal).actions.billing.close({ invoiceId })
  }
}
```

## Options

| Option    | Default      | Meaning                                                                                       |
| --------- | ------------ | --------------------------------------------------------------------------------------------- |
| `praxem`  | required     | The runtime, or a (possibly async) function returning it                                      |
| `prefix`  | `'/api'`     | Where the routes are served. Match `createPraxem({ prefix })`                                 |
| `role`    | `'combined'` | `'combined'` serves and runs local jobs; `'server'` only serves; `false` to start it yourself |
| `sockets` |              | Passed to `attachNodeSockets`: path, frame limits, session revalidation                       |

In a worker built with `NestFactory.createApplicationContext`, there is no HTTP server: the module
starts the runtime (and its jobs, in the combined role) and serves nothing.

Express platform. Apache-2.0. Part of [Praxem](https://github.com/Seraa-AI/praxem#readme).
