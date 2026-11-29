---
'@noda/core': minor
---

`ctx.invoke` now runs the nested call in its caller's transaction, instead of opening its own. An
invocation is one transaction however many actions it calls: a nested write rolls back with its
caller, and its projections and jobs are delivered once, after the outer commit. On Prisma this
also stops a nested call holding a second connection, which could deadlock against its caller.

If a nested call fails, its caller's invocation fails too, even when the caller catches the error.
Its partial writes are in the shared transaction and cannot be undone on their own.
