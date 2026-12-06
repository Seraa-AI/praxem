---
'@praxem/core': minor
---

A store implements only the writes it supports. `get` and `list` are required; `create`, `update` and `delete` are optional. A read-only or append-only store no longer has to implement writes just to throw, and the bound store keeps exactly the methods it has, so calling a missing one doesn't compile. Stores with every write type as before, including calls that pass explicit type arguments to `resourceStore`. New exports: `ServedStore`, `ResourceStoreOptions` and `BoundMarker`. `StoreRecord` is now `Record<string, ServedStore<any>>`.
