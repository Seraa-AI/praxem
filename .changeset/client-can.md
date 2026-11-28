---
'@noda/client': minor
'@noda/react': minor
---

The client reads what its caller may do: `client.manifest()`, `client.can(actionId)` and, in React,
a typed `useCan(actionId)` from `createNodaHooks`. The guard-filtered manifest is read once per
principal and forgotten on `reset()`. `HttpTransport` gains an optional `manifest()`, which
`httpTransport` implements.
