---
'@noda/core': minor
---

Action guards, and a surface on every invocation.

- **`guards`** on `defineApp`, `definePlugin` and each action: predicates `({ principal, invocation, action, plugin }) => boolean | Promise<boolean>`, checked app, then plugin, then action. `invoke` checks them before the input is validated and before a request key is claimed. Return `false` to refuse with `forbidden`, or throw a `RuntimeError` to refuse with your own message. Anything else a guard throws is concealed as `action_failed`. The app's and plugin's guards also cover `list` and `resolve`.
- **`Principal` is meant to be widened** with declaration merging (`declare module '@noda/core' { interface Principal { … } }`), so guards can read user kinds, roles and capabilities with their types checked.
- **`runtime.can(principal, actionId, { surface })`** answers from the same guards without running anything.
- **`InvocationMeta.surface`** is `'ui' | 'agent'`. `InvokeOptions.surface` sets it and defaults to `'ui'`. Tool calls run as `'agent'`, nested invocations inherit their caller's surface, and a scheduled job keeps the surface it was scheduled from (`Job.surface`).
- **`runtime.projectExtensions(principal, { surface })`** publishes only the entries for actions, resources and plugins the caller can reach.
- **Breaking:** `runtime.manifest(principal, { surface })` now takes the caller and resolves to only the actions their guards admit. `GET /actions` resolves the principal and serves the filtered list.
- **Breaking:** `runtime.tools()` and `ctx.tools()` now return a promise and leave out tools the guards refuse to the `'agent'` surface. Change `tools: ctx.tools()` to `tools: await ctx.tools()`.
