---
'@praxem/core': minor
---

Actions can reach the invocation's transaction as `ctx.tx`: the handle the app's `TransactionRunner` produced, the same one its store factories receive, shared by nested `ctx.invoke` calls. Use it for work a resource store doesn't fit, such as batched inserts or reads across tables, instead of disguising it as a store's `create`. Writes made through it aren't tracked, so nothing is published for them. It's `undefined` with no runner.
