---
'@noda/react': minor
---

`useResourceState` tells a record's loading, missing and failed states apart.

`useResource` returns the record or `undefined`, which leaves a view unable to tell "still loading" from "deleted or not yours" from "the read failed". `useResourceState` (also on `createNodaHooks`) takes the same input and returns `{ data, isLoading, isMissing, error, isStale }`. `isMissing` means a read completed and found nothing, and it does not retrigger the read. `useResource` is unchanged and now delegates to it.
