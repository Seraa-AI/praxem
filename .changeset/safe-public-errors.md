---
'@noda/core': patch
'@noda/node-ws': patch
---

An exception that is not a `RuntimeError` no longer reaches a client with its own text. It arrives as `action_failed` with the message `"<action id>" failed.` (or `internal`, outside an action), over HTTP, thread events and the socket alike, and the original is logged on the server as `invocation.failed`, `thread.turn-failed` or `http.unhandled`. A server-side caller of `runtime.invoke` still has it as `error.cause`.

To show a client a message, throw one of `errors.*` (`errors.notFound('No such note')`) or a `RuntimeError`; those pass through unchanged. `toWireError(error)` is exported for hosts that serialize errors themselves.
