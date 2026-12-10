---
'@praxem/core': minor
---

Nested `ctx.invoke` calls stop at 32 deep with an error that names the actions in the loop, instead of recursing until the process runs out of memory. Change the limit with `createPraxem({ maxInvokeDepth })`. An action sees the actions that led to it in `ctx.trace.callers`.
