---
'@praxem/core': minor
---

`praxem.route(handler, { maxBodyBytes })` holds a route you write, such as an upload, to the rules Praxem's own routes follow. A request from another site (anything but a GET or HEAD) is refused, the principal is resolved before the handler runs, the body is cut off past `maxBodyBytes` (counted as it's read, so a chunked upload can't get around it), and the handler gets a `caller` acting as the request's principal. Whatever the handler throws reaches `onError` and is answered the way Praxem's routes answer it.

`errorResponse(error, log)` builds that answer for a host serving routes without `createPraxem`: the status for the error's code, the same `{ error }` body, and `Retry-After` when the refusal says how long to wait. An error that isn't a `RuntimeError` is logged and answered with a generic 500.

Praxem's handler now builds every error through it, so a cross-origin refusal and an unknown route also say `retryable: false`, as a thrown `forbidden` or `not_found` already did. A `maxBodyBytes` that isn't zero or more, such as `NaN` from an unset variable, is now refused when the runtime is created instead of turning the limit off.
