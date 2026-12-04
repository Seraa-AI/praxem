# Vite + React

The smallest host: no server of your own. `@praxem/vite` runs the Praxem app inside `vite dev`, serves
its routes under `/api` and takes the `/_ai` socket.

```sh
pnpm --filter example-vite-react dev   # http://localhost:3031
```

The app itself (`@praxem-examples/notes`, in `examples/shared`) is the same in every example; only the
host differs. `vite.config.ts` is the whole integration.

This is development only. To deploy, serve the same runtime from a server: see the Express, Nest or
TanStack Start examples.
