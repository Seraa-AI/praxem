---
'@praxem/core': minor
'@praxem/protocol': minor
'@praxem/client': minor
'@praxem/react': minor
---

A read computed from many records, such as a total, can now update live. Declare what it depends on with `dependsOn`: a resource type, meaning any record of it in the caller's organization, or a collection, as a list or a function of the input. `useRead(action, input)` in React, or `client.read` outside it, shows the result and reads it again when any of those change, in this tab or another. A burst of changes costs at most two reads.

Every write now also publishes one `type.changed` frame per resource type it touched, to that type's topic in the writer's organization. It carries no record. Watching it is allowed to whoever may list the type in that organization. `runtime.announce` takes an `orgId` on a resource to do the same for a change made outside an action.

Breaking for anyone with their own `TopicScheme`: it needs `type(orgId, type)` and `typeOf(topic)`. A `dependsOn` naming neither a resource type nor an owned collection, or set on an action that isn't a read, is refused when the runtime is created.
