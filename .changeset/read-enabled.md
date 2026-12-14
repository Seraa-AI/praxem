---
'@praxem/react': patch
---

Reads can wait: `useRead(action, input, { enabled })` and `useCollection(name, source, { enabled })`. With `enabled: false` nothing is read and nothing is `isLoading`, and the read starts when `enabled` turns `true`. A held-back `useRead` opens no read at all, so an input that isn't ready is never sent. A held-back `useCollection` doesn't watch its name either, and shows what the cache holds when it renders. Turning `enabled` on is `isLoading` from that render on, with no moment of "no items". This replaces hand-built memoized read handles. New exported type: `UseReadOptions`.
