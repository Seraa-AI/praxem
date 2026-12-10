---
'@praxem/core': patch
'@praxem/client': patch
'@praxem/react': patch
---

Server-only actions are left out of a client's types. An action declared `exposure: 'server'` keeps that in its type, so `client.actions`, `client.can` and the React hooks (`useAction`, `useCan`, `useCollection`) no longer offer it: calling one is a compile error rather than a `not_found` at runtime. Code that named a server-only action through a client stops compiling, and every such call already failed. `createCaller` and `ctx.invoke` still see every action. `ClientActionsOf<App>` is the filter, exported for code that types its own client.
