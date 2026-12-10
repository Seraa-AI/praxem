---
'@praxem/core': patch
---

Nested `ctx.invoke` calls stop at 32 deep with an error that names the end of the chain, instead of recursing until the process runs out of memory. Change the limit with `createPraxem({ maxInvokeDepth })`: it is how many calls may nest, so `0` refuses every nested call. An action sees what led to it in `ctx.trace.callers`.
