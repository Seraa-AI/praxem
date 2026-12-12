---
'@praxem/core': minor
---

`praxem.runners` gives the app's runners to the host, each with its own type: `praxem.runners.background.queue('email')` on a BullMQ runner, for a test harness or a health check, with no reference kept on the side.

`defineApp` keeps each runner's type, and `App` has a third type parameter, `Runners`, defaulting to `Record<string, Runner>`.

Breaking: an app's `runners` is now typed exactly, so indexing it with an arbitrary string (`app.runners[name]`) no longer compiles. Name the runner, or widen with a `Record<string, Runner>` annotation where the name is dynamic.

Also breaking, for the same reason: a bare `Praxem` (typed as any app's) can no longer be passed where a `Praxem<typeof app>` of an app with named runners is expected. Keep the app's own type where the runtime is created and passed around; `@praxem/vite` now does (below).
