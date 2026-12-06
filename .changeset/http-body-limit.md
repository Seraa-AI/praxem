---
'@praxem/core': minor
'@praxem/protocol': minor
---

HTTP request bodies over `maxBodyBytes`, 1 MiB by default, are refused with 413 and the new `too_large` error code before they are buffered. Bodies used to be read whole with no ceiling, so one request could hold as much memory as it sent. The default matches the socket frame limit. Raise it with `createPraxem({ maxBodyBytes })`.
