---
'@praxem/core': patch
---

A store can have methods beyond get, list, create, update and delete. Any other method on the store is a read and reaches an action typed; until now it type-checked but was missing at runtime, and a full store's extra methods were also missing from its type. Only methods pass through, bound to the store so a class keeps its private fields, outside an action too. Writes of the store's own go in the new `writes` option of `resourceStore`. The records each one hands back are published as changed; one whose result isn't those records names them with `store.changed(...)` or `store.removed(...)`. `WritingStore`, `StoreWrite` and `WriteResult` are exported for writes kept in helpers.
