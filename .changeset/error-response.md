---
'@praxem/core': patch
---

`praxem.route(handler, { maxBodyBytes })` makes a route of the host's own, such as one that takes an upload, keep the rules Praxem's routes keep. It refuses a write from another site, cuts the body off past `maxBodyBytes` (counted as it's read, so a chunked upload can't get around it), resolves the principal before the handler runs, and hands the handler a `caller`. Whatever the handler throws reaches `onError` and is answered the way Praxem's routes answer it.

`errorResponse(error, log)` builds that answer for a host serving routes without `createPraxem`: the status for the error's code, the same `{ error }` body, and `Retry-After` when the refusal has one. An error that isn't a `RuntimeError` is logged and answered with a generic 500.

Praxem's handler now builds every error through it, so a cross-origin refusal and an unknown route also say `retryable: false`, as a thrown `forbidden` or `not_found` already did.
