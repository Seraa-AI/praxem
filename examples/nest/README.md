# NestJS

Praxem in a Nest app. Importing `PraxemModule.forRoot({ praxem })` serves the routes under `/api`, takes
the `/_ai` socket on Nest's server, and ties the runtime to the app's lifecycle. Your own controllers
and providers sit beside it, and can inject the runtime as `PRAXEM`.

```sh
pnpm --filter example-nest dev     # http://localhost:3033, client through Vite middleware
pnpm --filter example-nest build   # the client, into dist/
pnpm --filter example-nest start   # production
```

`src/app.module.ts` is the integration, plus a service and controller of your own that call a Praxem
action (`GET /stats`). The notes app lives in `examples/shared` and is identical in every example.

Nest's JSON body parser stays on: Praxem reads the body it parsed, and the client sends no body for an
action without input.
