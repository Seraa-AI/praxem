# Topic access and filtering

Status: design idea, not a frozen specification.

Topics are a security boundary. A client knowing a topic name or resource ID must not be sufficient to subscribe to it, replay its history, or receive future events.

The central rule should be:

> A client may describe the state it wants to observe. Only server-owned policy decides whether that client may observe it.

Calling this facility only a `filter` would blur two different concerns:

- **authorization** decides whether a principal may join a topic at all;
- **event filtering** optionally decides which events an authorized subscriber may receive.

Authorization is required for externally subscribable topics. Event filtering is optional and should be uncommon.

## Secure defaults

Every topic should explicitly declare its exposure:

```ts
type TopicAccess<TKey, TEvent, TContext> =
  | {
      visibility: 'private'
    }
  | {
      visibility: 'public'
    }
  | {
      visibility: 'protected'
      authorize: TopicAuthorizer<TKey, TContext>
      filter?: TopicEventFilter<TKey, TEvent, TContext>
    }
```

The modes mean:

- `private`: runtime-internal; remote clients cannot join;
- `public`: anonymous remote subscription is deliberately allowed;
- `protected`: the runtime must authorize the current principal before joining.

There should be no implicit externally subscribable default:

```ts
defineTopic({
  id: 'todos.activity',
  key: TodoActivityTopicKey,
  // Invalid: access has not been declared.
})
```

A missing policy should be a construction or startup error. A warning alone is not safe enough for an authorization boundary.

During migration, Praxem may support a temporary development policy:

```ts
defineApp({
  topicSecurity: {
    missingPolicy: 'warn-and-deny',
  },
})
```

Even then, the runtime must deny the subscription. Production should reject the application configuration at startup.

## Topic definition

A protected topic could look like this:

```ts
const todoTopic = defineTopic({
  id: 'resource.todo',

  key: z.object({
    todoId: z.string(),
  }),

  access: {
    visibility: 'protected',

    async authorize({ key, principal, ctx }) {
      const todo = await ctx.store.todos.get(key.todoId)

      return todo !== null && todo.organizationId === principal.organizationId
    },
  },
})
```

The authorization input should be deliberately small:

```ts
type TopicAuthorizationInput<TKey, TContext> = {
  topicId: string
  key: TKey
  principal: Principal
  ctx: TContext
}
```

It must use a trusted principal constructed by the server. Identity or organization claims supplied inside the topic key are not authoritative.

## Subscription lifecycle

The runtime should process a join in this order:

```text
receive join frame
    ↓
validate protocol frame
    ↓
resolve topic definition
    ↓
parse topic key
    ↓
authenticate principal
    ↓
authorize subscription
    ↓
establish replay boundary
    ↓
subscribe and replay
    ↓
deliver live events
```

No snapshot, cursor information, replay entry, existence signal, or live event may be returned before authorization succeeds. Otherwise the join endpoint can leak data even when it ultimately denies access.

Authorization failure should return a stable public error:

```ts
{
  type: "topic.join.failed",
  requestId,
  error: {
    code: "topic_access_denied",
    message: "You cannot subscribe to this topic.",
  },
}
```

Logs and tracing may retain the internal reason, but it should not be exposed to the client.

## Authorization is not event filtering

Some topics may contain events with different visibility rules:

```ts
defineTopic({
  id: 'organization.activity',
  key: z.object({
    organizationId: z.string(),
  }),

  access: {
    visibility: 'protected',

    authorize({ key, principal }) {
      return key.organizationId === principal.organizationId
    },

    filter({ event, principal }) {
      return event.visibility === 'organization' || event.ownerId === principal.userId
    },
  },
})
```

This filtering runs only after the subscription has been authorized.

Per-event filters have costs:

- they run on every candidate event for every relevant subscriber;
- policy changes can make replay semantics difficult;
- they increase the chance of leaking information through mistakes;
- subscriber-specific filtering reduces the usefulness of shared fan-out;
- expensive filters can become a denial-of-service vector.

Prefer separate topics with uniform visibility when possible. Use per-event filtering only when the domain genuinely requires different authorized subscribers to see different events on the same topic.

## Do not accept arbitrary client predicates

Clients should send a typed topic key, not executable predicates or database-like expressions:

```ts
{
  type: "topic.join",
  topic: "resource.todo",
  key: {
    todoId: "todo_42",
  },
}
```

Avoid APIs such as:

```ts
{
  topic: "todos",
  filter: "organizationId = 'org_1'",
}
```

Client-controlled predicates are difficult to validate, authorize, index, version, and execute safely. The server-owned topic definition should interpret a schema-validated key using trusted application state.

## Generated resource topics

Plugins already define resource schemas, so resource access should live beside the resource definition:

```ts
defineResource({
  type: 'todo',
  key: 'id',
  schema: TodoSchema,

  access: {
    async subscribe({ ref, principal, ctx }) {
      const todo = await ctx.store.todos.get(ref.id)

      return todo !== null && todo.organizationId === principal.organizationId
    },
  },
})
```

The generated `resource.todo` topic delegates to this policy. Plugin authors should not have to define a second, disconnected rule for generated resource topics.

The same resource access policy should preferably govern:

```text
HTTP read
resource topic join
resource replay or snapshot
resource discovery
resource parts embedded in threads
```

This prevents transport-specific authorization drift.

## Collection topics

Collection subscription policies belong on collection definitions:

```ts
defineCollection({
  id: 'todos.list',
  input: TodoFilterSchema,

  access: {
    subscribe({ input, principal }) {
      return input.organizationId === principal.organizationId
    },
  },
})
```

However, tenant and identity scope should normally be derived from the principal rather than accepted from the client:

```ts
client.todos.list({
  status: 'pending',
})
```

The server adds `principal.organizationId` to the query scope. This is both safer and easier to use than requiring every caller to repeat trusted identity fields.

Collection query filters and collection authorization must remain separate:

```text
query filter
= which authorized records the caller requested

authorization policy
= which records the caller is permitted to request
```

A restrictive query does not replace authorization.

## Thread topics

Threads need a secure built-in policy because they are core runtime infrastructure:

```ts
threadAccess: {
  async authorize({ thread, principal }) {
    return (
      thread.organizationId === principal.organizationId &&
      thread.participants.includes(principal.userId)
    );
  },
}
```

The same policy must cover:

- loading a thread snapshot;
- joining and replaying its topic;
- sending a message;
- executing a command within it;
- stopping or cancelling an invocation;
- observing invocation progress and results.

It would be unsafe for `thread.join` and `thread.send` to implement different ownership rules.

## Policy freshness

Authorization at join time is necessary but may not be sufficient for long-lived subscriptions. A user can lose organization access while a socket remains connected.

Praxem should support explicit access invalidation:

```text
membership revoked
    ↓
publish authorization invalidation
    ↓
re-evaluate or terminate affected subscriptions
```

Possible v1 behavior:

1. authorize on every join and reconnect;
2. expose `session.reauthorize()` or `topics.revokePrincipal()`;
3. require auth plugins to trigger reauthorization when identity or membership changes;
4. terminate subscriptions that no longer pass policy.

Re-running database authorization on every event would be correct but unnecessarily expensive for most topics.

## Policy outcomes and observability

An authorizer may need more information than a boolean internally:

```ts
type AuthorizationDecision =
  | { allow: true }
  | {
      allow: false
      reason: 'unauthenticated' | 'wrong_tenant' | 'not_participant' | 'not_found'
    }
```

The client still receives a generic denial. The structured internal reason supports logs, metrics, tests, and development tools.

Useful metrics include:

```text
topic_join_total{topic,outcome}
topic_authorization_duration_ms{topic}
topic_event_filter_total{topic,outcome}
topic_subscription_revoked_total{topic,reason}
topic_active_subscriptions{topic}
```

Topic keys and principal identifiers must be redacted or hashed according to application policy.

## Required tests

The design is not complete without tests proving:

- protected topics deny anonymous joins;
- missing policies fail app construction or deny in development mode;
- malformed keys fail before authorization;
- denial sends no snapshot, replay, cursor, or existence information;
- principals cannot cross tenant boundaries by changing a topic key;
- resource, collection, and thread access use their declared policies;
- reconnect performs authorization again;
- revoked access terminates existing subscriptions;
- filtered events never reach unauthorized subscribers;
- authorization errors do not leak internal details;
- slow or expensive filters are bounded and observable.

## Recommended first implementation

Start without per-event filtering:

1. add explicit `private`, `public`, and `protected` topic exposure;
2. require `authorize` for every protected topic;
3. deny missing policies and fail production startup;
4. authorize before replay or subscription registration;
5. add resource and thread policy adapters;
6. reauthorize on reconnect;
7. add policy invalidation for revoked membership;
8. add per-event filters only after a real use case requires them.

This keeps the security model understandable while preserving an extension point for more complex topics.

## Invariants

> Topic names and resource identifiers are routing information, not proof of access.

> No topic state is revealed before authorization succeeds.

> Missing access policy means deny, never allow.

> Clients provide schema-validated topic keys; server-owned policy makes authorization decisions.

> Query filtering, topic authorization, and per-event filtering are separate concerns.

> Reconnect and replay cross the same authorization boundary as the initial join.
