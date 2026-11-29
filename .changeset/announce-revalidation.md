---
'@noda/core': minor
---

`announcements` and `runtime.announce` take `{ revalidate: { orgId?, userId? } }`, which re-checks
the live sockets it matches (`{}` matches every socket). A write that grants or revokes access
outside any action records the re-check in its own transaction, just as an action writing a
`grantsAccess` record does.
