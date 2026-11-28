---
'@noda/client': minor
'@noda/react': patch
---

A response that crosses `client.reset()` is neither written to the cache nor returned to the caller,
for discovery (`resources.list`, `resources.resolve`) as well as action calls. Discovery used to
write it, so the previous principal's record reappeared in the emptied cache; an action call used to
resolve with it. Both now reject with `ClientResetError`. `useResourceState` treats that as a cue to
read again for the new principal, not as a failure.
