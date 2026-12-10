---
'@praxem/core': minor
'@praxem/client': minor
'@praxem/react': minor
---

Server-only actions are left out of a client's types. An action declared with `exposure: 'server'` keeps that literal in its type, so `client.actions`, `useAction` and `useCan` no longer offer it, and calling it is a compile error rather than a `not_found` at runtime. `createCaller` and `ctx.invoke` still see every action. `ClientActions<Actions>` is the filter, exported for code that builds its own typed client.
