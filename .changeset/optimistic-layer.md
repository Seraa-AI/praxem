---
'@noda/core': patch
'@noda/client': minor
'@noda/react': minor
---

Optimistic updates. Pass `optimistic` to an action call — `client.actions.todos.complete(input, { optimistic })` or `useAction(...).run(input, { optimistic })` — with a function that predicts the action's effect on cached records: `view.update(type, id, (current) => next)` or `view.remove(type, id)`, typed by resource. The prediction is an overlay over the canonical record and is removed when the call settles, after the server's changes on success, so nothing flickers back. `cache.isOptimistic(ref)` says whether a record is showing a prediction. Optimistic creation is not supported.

`definePlugin` keeps a plugin's literal id when it is written inline in `defineApp({ plugins: [...] })`; it was widened to `string`, which turned every action id into `${string}.key` and untyped `client.actions.<plugin>.<action>`.
