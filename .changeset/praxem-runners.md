---
'@praxem/core': minor
---

`praxem.runners` gives the app's runners to the host, each with its own type: `praxem.runners.background.queue('email')` on a BullMQ runner, for a test harness or a health check, with no reference kept on the side.

`defineApp` keeps each runner's type, and `App` has a third type parameter, `Runners`, defaulting to `Record<string, Runner>`.

Breaking: an app's `runners` is now typed exactly, so indexing it with an arbitrary string (`app.runners[name]`) no longer compiles. Name the runner, or widen with a `Record<string, Runner>` annotation where the name is dynamic.
