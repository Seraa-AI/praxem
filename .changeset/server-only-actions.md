---
'@praxem/core': minor
---

Actions can be server-only: `exposure: 'server'`. `createCaller`, `ctx.invoke`, jobs and lifecycle hooks can call them. A call over HTTP gets the same `404 not_found` as an action that doesn't exist, the client manifest leaves them out, a thread message can't name them in a command part, and `tools()` never offers them to a model. An action that takes input only the server can vouch for, such as a hash computed by an upload route, no longer has to re-check it. `InvokeOptions.remote` and `CanOptions.remote` mark a call as coming from the network; the transports set it.
