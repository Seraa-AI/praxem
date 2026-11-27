---
'@noda/core': minor
---

App-declared topics are authorized on join, and a topic nobody declared is refused.

- **`defineTopic` takes `parse` and `access`.** `parse(topic)` is the inverse of `key`: the params a topic string names, or `undefined` when it is not this topic. A topic without params returns whether the string is its own. `access({ principal, params })` decides who may join, with the params already validated against the topic's schema.
- **Breaking:** `canObserve` used to admit any topic that was not a thread. A topic that no definition claims is now refused, as is a claimed topic that declares no `access`. The server can still publish to any topic. A policy that throws a `forbidden` or `unauthorized` `RuntimeError` reads as a refusal; anything else it throws propagates as a fault.
