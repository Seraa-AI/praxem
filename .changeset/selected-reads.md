---
'@noda/react': minor
---

`useResource`, `useResourceState` and `useCollection` take `select` (and optionally `equal`): a
component reads part of a record or a derived view of a list, and renders only when that part
changes. Selections are compared one level deep by default.
