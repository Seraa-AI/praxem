---
'@praxem/client': patch
---

`httpTransport` signs requests the way the socket does. `token` is a supplier asked on every request and sent as `Authorization: Bearer <token>`: nothing for a guest, and a supplier that throws fails the call as `unauthorized` without sending it. `credentials` is fetch's own option, sent only when set, so fetch's default applies otherwise and a `fetch` wrapper that sets it keeps working. One `token` function (the new `TokenSupplier` type) can sign both transports, and wrapping `fetch` to add a header is no longer needed. A header named in `headers`, in any case, replaces the token's.
