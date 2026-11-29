---
'@noda/core': minor
'@noda/client': minor
---

A resource can be declared `perViewer`: its `resolve` computes fields from who is asking, or leaves
out what they may not see. Such a record is never broadcast. A change to it reaches watchers as
`resource.invalidated`, and reaches the action's caller as an `invalidated` change. The action's
output isn't lifted into the cache, and a list entry that would carry it becomes a list
invalidation. Each client reads it again as itself. `WireChange` gains the `invalidated` kind, and
the client marks the record stale when it sees one.
