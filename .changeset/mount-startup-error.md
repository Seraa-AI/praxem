---
'@praxem/core': patch
---

A `mount()` whose startup fails now rejects with the startup error, such as Redis refusing the connection, rather than `TypeError: detachMountedSignals is not a function`.
