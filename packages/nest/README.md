# @praxem/nest

Serve a Noda runtime from a NestJS application: its routes under a prefix, its WebSocket upgrade on
Nest's HTTP server, and its lifecycle tied to the module's.

```bash
pnpm add @praxem/nest @praxem/core
```

```ts
// app.module.ts
import { Module } from '@nestjs/common'
import { NodaModule } from '@praxem/nest'
import { noda } from './noda' // createNoda({ app, storage, ... })

@Module({ imports: [NodaModule.forRoot({ noda })] })
export class AppModule {}
```

That is all: `POST /api/actions/:id`, discovery and the rest are served, `/_ai` takes sockets, and the
runtime starts with the module and closes on `app.close()`. Nest's JSON body parser can stay on;
Noda reads the body it already parsed.

## Calling Noda from your own providers

The runtime is exported as `NODA`, so a controller or service can invoke actions directly, through
the same guards as every other caller:

```ts
import { Inject, Injectable } from '@nestjs/common'
import { NODA } from '@praxem/nest'
import { createCaller, type Noda, type Principal } from '@praxem/core'
import type { App } from './app'

@Injectable()
export class Billing {
  constructor(@Inject(NODA) private readonly noda: Noda) {}

  close(invoiceId: string, principal: Principal) {
    return createCaller<App>(this.noda.runtime, principal).actions.billing.close({ invoiceId })
  }
}
```

## Options

| Option    | Default      | Meaning                                                                                       |
| --------- | ------------ | --------------------------------------------------------------------------------------------- |
| `noda`    | required     | The runtime, or a (possibly async) function returning it                                      |
| `prefix`  | `'/api'`     | Where the routes are served. Match `createNoda({ prefix })`                                   |
| `role`    | `'combined'` | `'combined'` serves and runs local jobs; `'server'` only serves; `false` to start it yourself |
| `sockets` |              | Passed to `attachNodeSockets`: path, frame limits, session revalidation                       |

In a worker built with `NestFactory.createApplicationContext`, there is no HTTP server: the module
starts the runtime (and its jobs, in the combined role) and serves nothing.

Express platform. Apache-2.0. Part of [Noda](https://github.com/Seraa-AI/noda#readme).
