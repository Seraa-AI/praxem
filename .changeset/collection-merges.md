---
'@noda/core': minor
'@noda/client': minor
'@noda/protocol': minor
---

A list can be sent the entries that joined and left, instead of being told to read again.

- **`resourceStore(…, { mergeable(name) })`** marks lists whose membership is the same for everyone allowed to watch them. A create, move or delete on such a list produces a `collection.changed` frame carrying the records that joined and the refs that left, instead of `collection.invalidated`. Only use it for a scoped name whose `collections.canWatch` admits just the people who share it, because the frame carries the record to every watcher.
- **The HTTP response** carries the same entries in its `changes`. The client that made the call updates its list from the action's return value, with no read.
- **The client** (`NormalizedCache.mergeCollection`) appends entries through the version-guarded projection path and removes leavers. It reads again instead when a further page is unread or a read is already owed. It moves the list's revision, so a read that left before the change cannot put the old membership back.
- **Fix:** a store's `update` now works out which lists a record left before writing it. A store that updates an object in place used to report no move, so the list a record left was never told.
- **New in `@noda/protocol`:** the `collection.changed` server frame and `CollectionEntryWire`.
