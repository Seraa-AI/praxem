# Thread definition migration

Status: proposed migration plan, not a frozen specification.

## Purpose

Noda's corrected mental model says:

```text
Resources — what the system knows
Actions   — what can be done
Threads   — where interactive work happens
Parts     — how that work becomes observable and interactive
```

The current runtime has durable Thread instances, ordered events, replay, turns, cancellation, and typed writers. What it lacks is a plugin-level declaration of what a kind of Thread means.

As a result:

- Actions compose `threadContext(parts)` as a writer facility;
- every Todo currently stores a permanent `threadId`;
- the client invents Thread IDs before sending;
- the global Thread runtime decides how all uncommanded messages behave;
- authorization cannot be derived from a declared subject or work kind;
- Noda cannot type Thread creation input or identify the Action that starts the work.

This migration introduces `ThreadDefinition` as a typed work entrypoint while keeping `Thread` as a durable instance.

It deliberately does **not** introduce a Workflow abstraction. Actions may invoke Actions. Noda should perfect Action and Invocation semantics before deciding whether another orchestration concept is necessary.

## 1. Definitions and instances

The first distinction is:

```text
ThreadDefinition
= a plugin-declared kind of interactive work

Thread
= one durable instance of that work
```

For example:

```text
Definition: todos.execution
    │
    ├── thread_1 executing todo_42
    ├── thread_2 executing todo_91
    └── thread_3 executing todo_42 again
```

A Resource does not permanently own a Thread merely because work can happen on it. Each work instance may link to zero or more subject Resources.

```text
Todo todo_42
    │
    ├── execution thread_1
    └── execution thread_3
```

The relationship belongs to the work record unless the product explicitly makes a canonical Thread part of its domain.

## 2. What a Thread definition should mean

A Thread definition should answer:

- What kind of work is this?
- What validated input starts it?
- Which Resource or Resources are its subjects?
- Which Action starts the work?
- Which plugin Parts may appear?
- Who may create, read, join, send to, or stop it?
- What interaction behavior is allowed after creation?

It should not answer:

- which WebSocket topic is used;
- how cursor replay works;
- how IDs propagate;
- how messages are persisted;
- which process runs the Action;
- how projection is delivered;
- how the runner retries an invocation;
- how backpressure is implemented.

Those are runtime responsibilities.

## 3. Proposed plugin API

The target shape is:

```ts
const todos = definePlugin({
  id: "todos",

  resources: (resource) => ({
    todo: resource({
      schema: TodoSchema,
      key: "id",
    }),
  }),

  parts: {
    progress,
    result,
    failure,
  },

  actions: (action) => {
    const execute = action({
      thread: "required",

      async execute(input, ctx) {
        await ctx.thread.write(
          progress({ /* ... */ }),
        );

        // Domain work.
      },
    });

    return { execute };
  },

  threads: (thread, plugin) => ({
    execution: thread({
      describe: "Work performed to execute a Todo.",

      input: z.object({
        todo: resourceRef(plugin.resources.todo),
      }),

      subject: ({ input }) => [input.todo],

      parts: [
        plugin.parts.progress,
        plugin.parts.result,
        plugin.parts.failure,
      ],

      start: plugin.actions.execute,

      access: todoExecutionThreadAccess,
    }),
  }),
});
```

This exact syntax is provisional. Its ordering is intentional:

```text
Resources
    ↓
Parts
    ↓
Actions
    ↓
Thread definitions
```

The Thread factory runs after the other registries are constructed, so it can receive typed references without circular Action initialization.

## 4. Minimum `ThreadDefinition` contract

The first version should remain small:

```ts
interface ThreadDefinition<
  InputSchema extends StandardSchema,
  StartAction extends Action,
> {
  readonly kind: "thread-definition";
  readonly id: string;
  readonly input: InputSchema;
  readonly describe?: string;
  readonly start: StartAction;

  subject?(context: {
    input: InferInput<InputSchema>;
    principal: Principal;
  }): ResourceRef | readonly ResourceRef[];

  readonly parts?: readonly Part[];
  readonly access: ThreadAccessPolicy;
}
```

The `start` Action input should be compatible with the Thread input. Initially, require the same parsed input type rather than inventing an input-mapping language.

If a mapping is genuinely needed later:

```ts
start: {
  action: plugin.actions.execute,
  input: ({ input }) => ({ todo: input.todo }),
}
```

Do not add this until a real case requires it.

## 5. Thread access is required

Thread definitions are security boundaries. Every externally accessible definition must declare policy:

```ts
access: {
  async create({ input, principal, ctx }) {
    const todo = await ctx.store.todos.get(input.todo.id);
    return todo?.organizationId === principal.organizationId;
  },

  async read({ thread, principal }) {
    return thread.orgId === principal.organizationId;
  },

  async participate({ thread, principal }) {
    return thread.participants.includes(principal.userId);
  },

  async stop({ thread, principal }) {
    return thread.createdBy === principal.userId;
  },
}
```

This may later compress to shared policies, but the runtime operations remain distinct:

```text
create
read snapshot
join/replay
send
stop/cancel
```

Missing access policy must deny. No Thread metadata, existence information, cursor, replay event, or live Part may be returned before authorization succeeds.

## 6. Thread instance model

The current Thread model contains only identity, organization, title, and creation time. A defined Thread needs more causal metadata:

```ts
interface Thread {
  id: string;
  definitionId: string;
  orgId: string;
  createdBy?: string;
  title?: string;

  subjectRefs: ResourceRef[];
  rootInvocationId?: string;

  status:
    | "starting"
    | "active"
    | "waiting"
    | "completed"
    | "failed"
    | "cancelled";

  createdAt: string;
  updatedAt: string;
}
```

The raw creation input should not automatically be stored on the Thread. It may contain sensitive or large values. The Invocation record already owns validated Action input. Persist only the fields required for Thread identity, access, presentation, and subject relationships.

### Legacy instances

Existing Threads have no `definitionId`. During migration they can be treated as:

```text
definitionId = "noda.legacy"
```

The legacy definition preserves the current global `onMessage` behavior until applications migrate.

## 7. Starting a Thread

Server-side:

```ts
const thread = await runtime.threads.start(
  todos.threads.execution,
  {
    todo: todos.resources.todo.ref("todo_42"),
  },
  { principal },
);
```

Client-side:

```ts
const thread = await client.threads.start(
  "todos.execution",
  {
    todo: {
      type: "todo",
      id: "todo_42",
    },
  },
);
```

The typed client should expose the namespaced proxy form when the app type is known:

```ts
const thread = await client.threads.todos.execution.start({
  todo: todo.ref,
});
```

Starting performs one runtime operation:

```text
resolve ThreadDefinition
    ↓
validate input
    ↓
authorize create
    ↓
derive subject Resources
    ↓
create durable Thread instance
    ↓
create root Invocation for start Action
    ↓
attach Invocation causal context to Thread
    ↓
execute or dispatch according to application policy
    ↓
return Thread identity and initial cursor
```

Thread creation and root Invocation creation must not be a fragile dual write. They should cross one durable boundary or use a recoverable creation state that can finish after a crash.

## 8. What appears in the transcript on start?

Starting defined work is not necessarily a user chat message. Noda should not invent text such as “Execute Todo 42.”

The initial Thread may contain:

```text
Thread created
Action Part: todos.execute / running
plugin-produced progress and content Parts
Action Part: completed or failed
```

The creation input remains represented by the linked subject Resource and Invocation record. A host may add a user-authored message when the start originated from explicit user text, but that is a surface decision.

This keeps programmatic work and conversational work honest.

## 9. Thread availability inside Actions

The current API uses:

```ts
action.with(threadContext(todoParts))({
  async execute(input, ctx) {
    await ctx.thread.write(...);
  },
});
```

That treats a Thread as a composable service. The corrected model should express whether threaded work is part of the Action's execution contract.

Three modes are sufficient:

```ts
type ActionThreadRequirement =
  | "none"
  | "optional"
  | "required";
```

### `none`

The Action has no Thread writer in its context. This should be the default for ordinary domain transitions.

### `optional`

The Action can run headlessly or within a Thread. Its context exposes an optional observation surface:

```ts
if (ctx.thread) {
  await ctx.thread.write(...);
}
```

Use sparingly; repeated conditionals can make domain code noisy.

### `required`

The Action is an interactive work capability and cannot run without a Thread:

```ts
const executeTodo = action({
  thread: {
    requirement: "required",
    parts: [progress, result, failure],
  },

  async execute(input, ctx) {
    await ctx.thread.write(progress(...));
  },
});
```

The runtime rejects a headless invocation before executing domain code.

This is a semantic requirement, not runtime topology. It says the capability is defined to produce an interactive work record.

## 10. Do Thread definitions need a Part allowlist?

Parts are already validated globally by their registered schemas. A Thread-level Part list can still serve useful purposes:

- client preloading of renderers;
- documentation and discovery;
- compatibility checks;
- preventing accidental cross-plugin output;
- retention policy analysis.

However, Threads may contain built-in Parts and Parts produced by child Actions from other plugins. A strict static allowlist could block legitimate composition.

Recommended first behavior:

```text
parts = declared/documented Part capabilities
runtime validation = any Part registered in the same app
```

Later, an explicit strict mode can enforce the declaration if real security or compatibility requirements justify it.

## 11. Messages after Thread creation

A Thread definition starts work, but a Thread may continue receiving messages. The current runtime has one global `onMessage` handler.

Do not immediately add arbitrary `onMessage` functions to every Thread definition. That would create a second untyped Action system.

Instead, future message handling should resolve to declared Actions:

```ts
thread({
  start: actions.execute,
  messages: {
    action: actions.respondToExecution,
  },
});
```

Or to an application-provided agent capability which itself invokes Actions.

For the first migration:

- command Parts continue invoking registered Actions;
- uncommanded messages continue through the legacy application handler;
- definitions may declare whether free-form messages are allowed;
- per-definition message routing is deferred until Action semantics are stronger.

This avoids smuggling Workflow-like orchestration into Thread definitions.

## 12. Threads do not orchestrate domain work

A Thread definition points to the Action that starts its work. It does not contain a step graph.

```ts
thread({
  start: actions.reviewContract,
});
```

The Action may invoke other Actions:

```ts
const reviewContract = action({
  async execute(input, ctx) {
    const extraction = await ctx.invoke(actions.extract, input);
    const classification = await ctx.invoke(actions.classify, extraction);
    return ctx.invoke(actions.finalize, classification);
  },
});
```

The Thread observes the causal invocation tree. It does not own or duplicate that orchestration.

This keeps the current architectural position:

> Actions orchestrate Actions. Threads provide interactive work context. No Workflow abstraction is introduced.

## 13. External orchestrators

Temporal, Inngest, Step Functions, and custom coordinators may orchestrate Noda Actions. The Thread model does not need to model those systems.

An external host should:

1. create or receive a Noda Invocation identity;
2. execute registered Actions through Noda's invocation runtime;
3. preserve causal and Thread context when supplied;
4. report durable invocation state;
5. never call plugin implementation functions directly.

A Thread may link to work hosted elsewhere:

```text
Thread thread_9
    │
    ▼
Noda root Invocation inv_12
    │
    ▼
Temporal/Bull/custom Runner
```

No public `Workflow` definition is needed to support this. If Action semantics later prove insufficient for durable waits or signals, that evidence can drive a separate decision.

## 14. Protocol changes

Add a Thread-start request and response to the HTTP/client API first. WebSocket creation is unnecessary initially.

Conceptual request:

```ts
POST /threads/todos.execution

{
  "input": {
    "todo": {
      "type": "todo",
      "id": "todo_42"
    }
  }
}
```

Response:

```ts
{
  "thread": {
    "id": "thread_9",
    "definitionId": "todos.execution",
    "subjectRefs": [
      { "type": "todo", "id": "todo_42" }
    ],
    "status": "starting",
    "createdAt": "...",
    "updatedAt": "..."
  },
  "invocationId": "inv_12",
  "cursor": null
}
```

Existing WebSocket frames remain responsible for joining, sending, stopping, and replaying after creation.

Eventually the protocol must include `definitionId` and Thread lifecycle updates, but avoid changing every frame when one snapshot/event addition is sufficient.

## 15. Client changes

The core client needs:

```ts
client.threads.start(definitionId, input)
client.thread(threadId)
```

The typed application client can derive:

```ts
client.threads.todos.execution.start(input)
```

Starting should:

1. call the canonical HTTP endpoint;
2. validate the Thread snapshot;
3. insert it into the Thread store;
4. join the Thread topic using the returned cursor;
5. expose the same `ThreadHandle` used for existing instances.

The server response establishes the snapshot/realtime handoff. The client must not invent a Thread ID or assume it is authorized before the server responds.

## 16. Todo V2 migration

Todo V2 already removes `threadId` from its Resource schema. The target registration becomes:

```ts
threads: (thread, plugin) => ({
  execution: thread({
    input: z.object({
      todo: todoV2Ref(),
    }),
    subject: ({ input }) => input.todo,
    start: plugin.actions.execute,
    parts: [
      plugin.parts.progress,
      plugin.parts.result,
      plugin.parts.failure,
    ],
    access: todoThreadAccess,
  }),
}),
```

The Todo page starts work with:

```ts
const thread = await client.threads.todosV2.execution.start({
  todo: { type: "todo", id: todo.id },
});

navigate(`/threads/${thread.id}`);
```

Or renders the returned Thread inline.

The execution Action no longer composes `threadContext(todoV2Parts)`. It declares a required Thread contract and receives a guaranteed writer when invoked from the Thread definition.

Direct non-interactive transitions such as `complete`, `reopen`, and `move` continue without Threads.

## 17. Migration phases

### Phase 1: registry and types

- Add `ThreadDefinition`, `ThreadRecord`, and a factory.
- Add a `threads` section to `PluginDefinition` and `Plugin`.
- Construct Thread definitions after Resources, Parts, and Actions.
- Assign namespaced IDs such as `todos.execution`.
- Add `AppThreads` typing and a flattened runtime registry.
- Reject duplicate definitions during app construction.
- Add type-level tests for Thread input and start-Action compatibility.

No runtime behavior changes in this phase.

### Phase 2: persisted instance metadata

- Extend `Thread` with definition, subject, creator, status, and update metadata.
- Update `ThreadStore` adapters.
- Treat existing records as `noda.legacy` during migration.
- Add Thread snapshot schema and validation.
- Keep the existing event log unchanged.

### Phase 3: canonical start path

- Add `runtime.startThread(definition, input, context)`.
- Resolve and validate the registered definition instance.
- Authorize creation before revealing state.
- Derive subject references.
- Create the Thread and root Invocation recoverably.
- Attach the Thread to the Invocation automatically.
- Invoke the declared start Action through the normal runtime.
- Add an HTTP route and typed client API.

### Phase 4: Action Thread requirements

- Add `none`, `optional`, and `required` Thread semantics to Action definitions.
- Make `none` the default.
- Expose a writer only when its type contract permits it.
- Reject a required-Thread Action when invoked headlessly.
- Replace `threadContext(parts)` in Todo V2.
- Retain `threadContext` as a deprecated compatibility adapter temporarily.

### Phase 5: access and interaction routing

- Apply definition access policy to create, snapshot, join, replay, send, and stop.
- Add policy invalidation for revoked access.
- Declare whether free-form messages and command Parts are allowed.
- Keep global `onMessage` as the `noda.legacy` behavior.
- Route defined interactions through Actions rather than arbitrary handlers.

### Phase 6: Todo and client migration

- Register `todosV2.execution`.
- Change the Todo UI to start the definition instead of inventing a Thread ID.
- Verify direct Todo Actions require no Thread.
- Verify multiple execution Threads can exist for one Todo.
- Remove permanent Thread ownership from the original Todo schema after data migration.
- Remove manual thread-routing options from plugin code.

### Phase 7: cleanup

- Deprecate implicit Thread creation on first `send` for defined Threads.
- Deprecate plugin use of `threadContext(parts)`.
- Remove global message routing once all Thread kinds are explicit.
- Retain a deliberately declared general conversation definition if the app needs one.

## 18. Implementation order by file

Likely changes:

```text
packages/core/src/thread-definition.ts
  ThreadDefinition and factory

packages/core/src/plugin.ts
  plugin/app Thread registries and type inference

packages/core/src/thread.ts
  persisted Thread instance metadata

packages/core/src/runtime.ts
  startThread and Action Thread requirements

packages/core/src/thread-runtime.ts
  definition-aware authorization and interaction

packages/core/src/http.ts
  canonical Thread start/read routes

packages/protocol/src/frames.ts
  Thread snapshots/lifecycle fields as needed

packages/client/src/client.ts
  typed start and hydration

packages/client/src/thread-state.ts
  definition/status metadata

apps/todo-start/src/todos-v2/plugin.ts
  execution Thread registration
```

Keep registry/types and runtime behavior in separate commits so the public shape can be tested before changing persistence or protocol semantics.

## 19. Required tests

### Registry and typing

- Thread IDs are namespaced and unique.
- Input is inferred by the typed client.
- The start Action input is compatible with Thread input.
- Definitions can reference plugin Resources, Parts, and Actions.
- A definition or Action instance from another app is rejected.

### Creation and access

- Invalid input creates no Thread.
- Unauthorized input reveals no Thread or Resource existence.
- Authorized creation records the definition, creator, subjects, and root Invocation.
- Thread and root Invocation cannot become an unrecoverable partial pair.

### Execution

- The start Action receives the new Thread automatically.
- A required-Thread Action fails before domain execution when called headlessly.
- Child Actions inherit the Thread structurally.
- Ordinary Actions remain usable without Threads.
- A crash after Thread creation resumes start rather than creating another Thread.

### Interaction

- Read, join, replay, send, and stop share the declared policy.
- Turns remain serialized per Thread.
- Cancellation reaches the active Invocation.
- Reconnect starts from a canonical cursor without gaps.
- Slow subscribers remain bounded.

### Todo acceptance

- Creating, completing, reopening, moving, and deleting a Todo create no Thread.
- Starting `todosV2.execution` creates exactly one Thread and one root Invocation.
- The Todo is linked as a subject without storing `threadId` on it.
- Two executions of one Todo produce two independent Threads.
- Progress, result, and failure Parts appear in the correct Thread.
- Failed work converges to the same state through HTTP and realtime projection.

## 20. Decisions to hold

Do not add these during the first migration:

- a Workflow registry or DSL;
- Thread-defined step graphs;
- arbitrary per-Thread `onMessage` implementations;
- a second Action execution path;
- permanent Resource-to-Thread ownership;
- client-generated authoritative Thread IDs;
- transport or runner configuration in Thread definitions;
- strict Part allowlists before composition requirements are understood.

## 21. Decisions still required

Before Phase 4, settle:

1. Whether a threaded Action should use `thread: "required"`, `action.threaded(...)`, or another semantic syntax.
2. Whether an optional Thread writer belongs in `ctx.thread` or a more general invocation observation surface.
3. Whether Thread `start` always invokes immediately or may follow application dispatch policy.
4. How a new interactive root differs from a child Action continuing the current Thread.
5. How Thread status derives from root Invocation status when later turns create additional root Invocations.
6. How long subject links and completed Thread metadata are retained.

These should be answered with Todo V2 and one approval-heavy example, not by inventing a Workflow abstraction.

## North star

The final Todo experience should read:

```ts
const execution = await client.threads.todosV2.execution.start({
  todo: Todo.ref("todo_42"),
});
```

The plugin declares that `todosV2.execution` is interactive work on a Todo, started by the `execute` Action and represented by Todo Parts.

Noda owns Thread identity, creation, authorization, causal context, invocation attachment, persistence, ordering, replay, cancellation, and delivery.

Actions continue to orchestrate Actions. Threads make that work observable and interactive. No Workflow concept is required.

