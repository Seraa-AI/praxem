---
'@praxem/core': minor
'@praxem/client': minor
'@praxem/react': minor
---

Server-only actions are left out of a client's types. An action declared `exposure: 'server'` keeps that in its type, so `client.actions`, `client.can`, the hooks from `createPraxemHooks` (`useAction`, `useCan`, `useCollection`) and the standalone `useAction` no longer offer it. The standalone `useCan` and `useCollection` take any string, as before.

Code that named a server-only action through a client stops compiling. A call already failed with `not_found`, and `can`/`useCan` already answered `false`, so remove them; a test that checks the server refuses one keeps the call under `@ts-expect-error`. An action whose type arguments are written out isn't certainly server-only by type, so a client keeps it and the server still refuses it.

`createCaller` and `ctx.invoke` still see every action. `ClientActionsOf<App>` is the filter, exported for code that types its own client.
