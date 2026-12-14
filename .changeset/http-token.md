---
'@praxem/client': patch
---

`httpTransport` signs requests the way the socket does: `token`, a supplier asked on every request and sent as `Authorization: Bearer <token>` (nothing for a guest, and a supplier that throws fails the call as `unauthorized` without sending it), and `credentials`, fetch's own, `'same-origin'` by default, sent explicitly on every request. One `token` function can sign both transports, and wrapping `fetch` to add a header is no longer needed. A header named in `headers` still wins.
