---
'@praxem/client': minor
'@praxem/react': minor
---

One name per state across the hooks and the client.

- `isLoading` means nothing to show yet, everywhere. `useCollection`'s `isLoading` is now false while a list is showing, which it wasn't before.
- `isRefreshing` means data is showing while a fresh read is on its way. It replaces `useCollection`'s `isPending`, and is new on `useRead`.
- `isPending` stays only on `useAction`, for a call in flight.
- `client.read(...).get()` returns `{ data, error, isLoading, isRefreshing }`, in place of `loading`.

Breaking: rename `useCollection(...).isPending` to `isRefreshing`, and a read state's `loading` to `isLoading`. Code that read `useCollection`'s `isLoading` as "a read is in flight" should check `isLoading || isRefreshing`.
