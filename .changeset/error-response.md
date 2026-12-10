---
'@praxem/core': patch
---

`errorResponse(error, log)` answers a failure the way Praxem's own routes do: the status for its code, the same `{ error }` body, and `Retry-After` when the refusal has one. A route the host writes itself, such as one that takes an upload and calls an action through `createCaller`, uses it so a client handles its refusals like any other. An error that isn't a `RuntimeError` is logged and answered with a generic 500.

Praxem's handler now builds every error through it, so a cross-origin refusal and an unknown route also say `retryable: false`, as a thrown `forbidden` or `not_found` already did.
