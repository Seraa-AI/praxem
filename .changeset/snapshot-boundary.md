---
'@noda/core': minor
'@noda/client': minor
---

A write between a read and a subscription is no longer missed.

- **A resource join sends the record's current value** (`resource.updated`, read as the joiner) before `topic.ready`, inside the same buffered boundary threads use. A write that landed after the client's HTTP read and before its subscription now arrives, instead of being missed until the next change. The client's version guard orders it against live frames that raced the join.
- **A list read waits for its topic's join to be acknowledged** when a join is in flight: subscribe, then read. It proceeds as soon as the join is acknowledged, refused, or its socket closes, and in any case within three seconds. With no join in flight it does not wait at all.
- `TopicManager.whenJoined(topic)` and `settle(topic?)` are new.
