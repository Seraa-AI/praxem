---
'@praxem/react': patch
---

Reads can wait: `useRead(action, input, { enabled })` and `useCollection(name, source, { enabled })`. With `enabled: false` nothing is read and nothing is `isLoading`, and the read starts when `enabled` turns `true`. A held-back `useRead` opens no read at all, so an input that isn't ready is never sent; a held-back `useCollection` shows what the cache holds, as `cache-only` does. This replaces hand-built memoized read handles. New exported type: `UseReadOptions`.
