---
'@noda/core': minor
---

Resource and collection topics are authorized on join, as thread topics already were.

- **Resource topics:** a socket may join `resource/<type>/<id>` only if `runtime.resolve` would return that record to it. That covers the plugin's and app's guards, middleware, the store's scoping and `canRead`. Unknown or missing records, and types without `resolve`, are refused.
- **Collection topics:** a socket may join `collection/<name>` only if a resource type owns the name (`${type}.list`, or `collections.owns(name)`), that type's guards admit a `list`, and `collections.canWatch` agrees for a name it declared. A name no resource owns is refused.
- **`canRead(entity, ctx)`** on a resource is new. It filters `list` and `resolve` results as well as topic joins, so HTTP and realtime give the same answer.
- **Breaking:** a client watching a collection whose name no resource owns is now refused. Declare it with `collections: { owns }` on the resource whose store invalidates it. Records of a type without `resolve` can no longer be watched.
- **Breaking:** `TopicScheme` gains `resourceOf(topic)` and `collectionOf(topic)`. A custom scheme must implement both, so that joins can be classified.
- App-declared topics are not covered yet; see `TODO.md`.
