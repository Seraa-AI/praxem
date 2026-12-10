---
'@praxem/core': minor
---

Nested `ctx.invoke` calls may go 32 deep; one deeper is refused instead of recursing until the process runs out of memory. A chain of actions that legitimately goes deeper than 32 now fails: raise the limit with `createPraxem({ maxInvokeDepth })` (or `createRuntime`), where `0` refuses every nested call. `DEFAULT_MAX_INVOKE_DEPTH` is the default.

The caller gets an `internal` error marked not retryable, so a queue doesn't spend its retries on a loop. The chain, which can name server-only actions, goes to the server log as `invoke.depth-exceeded` rather than to the client. An action sees what led to it in `ctx.trace.callers`.
