# Express

Praxem in an Express server. `praxemExpress` gives the routes as middleware and `attach(server)` takes the
`/_ai` socket; your own routes and middleware sit beside them.

```sh
pnpm --filter example-express dev     # http://localhost:3032, client through Vite middleware
pnpm --filter example-express build   # the client, into dist/
pnpm --filter example-express start   # production: Express serves dist/ and the API
```

`src/app.ts` is the integration (a dozen lines); `src/server.ts` adds the client and listens. The
notes app itself lives in `examples/shared` and is identical in every example.
