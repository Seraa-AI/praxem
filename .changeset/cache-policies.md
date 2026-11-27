---
'@noda/client': minor
'@noda/react': minor
---

Cache policies.

- **Pagination.** A collection whose action returns `{ items, nextCursor? }` takes `paginated: true`; `fetchMore()` appends the next page (skipping identities already held) and `hasMore()` says whether there is one. `refetch()` reads the first page again and replaces the list.
- **`client.reset()`** for a change of principal (sign-out, organization switch): empties the cache, thread state and resume cursors, discards any response that left before it, and reconnects the socket so the session is the new principal.
- **Reconnects** mark everything stale so watched records and lists read again, since projections published while the socket was down never arrived. Opt out with `createClient({ refetchOnReconnect: false })`.
- **`useCollection` fetch policies**: `cache-and-network` (default), `cache-first`, `cache-only`. It also returns `fetchMore`, `hasMore` and `isFetchingMore`.
- **Breaking:** `createNodaHooks().useCollection` infers the entry type from the action (`Item[]`, or `{ items: Item[] }`), checks `input` against it, and refuses actions that return neither. Remove a hand-written type argument — `useCollection<Todo>('todos', …)` becomes `useCollection('todos', …)` — and give the action an `output` schema if its result is untyped.
- `websocketTransport({ WebSocketImpl })` accepts any `WebSocketLike`, not only the browser's class.
