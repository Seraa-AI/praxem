---
'@praxem/core': minor
'@praxem/protocol': minor
'@praxem/client': minor
'@praxem/react': minor
---

A read computed from many records, such as a total, can now update live. Declare what it depends on with `dependsOn`: a resource type, meaning any record of it in the caller's organization, or a collection, as a list or a function of the input. `useRead(action, input)` in React, or `client.read` outside it, shows the result and reads it again when any of those change, in this tab or another. Changes that arrive while a read is in flight cause one more read, not one each.

Every write now also publishes one `type.changed` frame per resource type it touched, to that type's topic in the writer's organization. It carries no record. Watching it is allowed to whoever may list the type in that organization. `runtime.announce` takes an `orgId` on a resource to do the same for a change made outside an action. A live read sends `praxem-read-only: 1`, and the runtime refuses anything but a read for it (`InvokeOptions.readOnly`), so a mutation passed to `useRead` never runs. A custom `HttpTransport` forwards the new `readOnly` call option as that header, and an API served cross-origin with an explicit `Access-Control-Allow-Headers` list must allow it.

Breaking:

- A custom `TopicScheme` needs `type(orgId, type)` and `typeOf(topic)`. The default scheme uses `changes/<type>/<orgId>`; an app topic of that shape whose type isn't a declared resource still reaches the app's own definition.
- A `dependsOn` list naming neither a resource type nor an owned collection, or set on an action that isn't a read, is refused when the runtime is created. A name returned by a `dependsOn` function is checked when the read runs.
- `ServerFrame` has a new `type.changed` member, so an exhaustive `switch` over it needs a case.
