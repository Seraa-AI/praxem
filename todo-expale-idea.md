Yes. With everything we have now, the Todo example can become a much better **reference application for Noda** because it exercises the framework without making Noda own inference.

I’d define the spike around one principle:

> **Noda owns application semantics around AI work. It does not own the AI call.**

So the Todo app proves resources, actions, threads, typed parts, realtime projection, normalized cache, transport portability, and pluggable inference.

# 1. What the Todo app does

A user can:

* create a Todo
* list/read Todos over HTTP
* open a Todo
* execute a Todo inside a thread
* watch the thread while work happens
* watch Todo state update elsewhere in the application
* delete a Todo
* reconnect while an execution is running
* use any AI provider/library inside `todos.execute`

Example Todo:

```ts
type Todo = {
  id: string;
  title: string;
  description?: string;

  status:
    | "pending"
    | "running"
    | "completed"
    | "failed";

  threadId: string;

  createdAt: string;
  updatedAt: string;
};
```

---

# 2. The complete mental model

```text
Resource
  Todo

Action
  todos.create
  todos.execute
  todos.delete

Thread
  durable interaction around executing the Todo

Message
  user/assistant turn inside the Thread

Part
  typed incremental content inside a Message

Topic
  live projection scope

Context
  facilities available to an Action

Transport
  HTTP + WebSocket

Cache
  normalized client resource state
```

And:

```text
AI library
     │
     │ produces data/streams
     ▼
Noda action
     │
     ├── writes typed Thread Parts
     ├── mutates Resources
     └── returns typed result
```

---

# 3. Package layout

For the spike:

```text
apps/
  todo-start/
    src/
      routes/
      server.ts
      app.ts
      client.ts

packages/
  noda/
    core/
    protocol/
    client/
    react/
    node-ws/

  todo-plugin/
```

Eventually:

```text
@noda/core
@noda/protocol
@noda/client
@noda/react
@noda/node-ws
```

But don't optimize package publishing yet.

---

# 4. The Todo plugin

This should be the central declaration.

```ts
export const todos = definePlugin({
  id: "todos",

  store: ({ organizationId }) =>
    createTodoStore({
      redis,
      organizationId,
    }),

  resources: {
    todo: defineResource({
      schema: TodoSchema,
      key: "id",
    }),
  },

  parts: {
    progress: definePart({
      schema: z.object({
        todoId: z.string(),
        progress: z.number().min(0).max(1),
        message: z.string(),
      }),
    }),

    result: definePart({
      schema: z.object({
        todoId: z.string(),
        summary: z.string(),
      }),
    }),

    error: definePart({
      schema: z.object({
        todoId: z.string(),
        message: z.string(),
      }),
    }),
  },

  actions: {
    create: createTodo,
    execute: executeTodo,
    delete: deleteTodo,
  },
});
```

Notice what's **not** here:

```text
OpenAI
Vercel AI SDK
TanStack AI
Mastra
WebSocket
React
TanStack Start
```

That's deliberate.

---

# 5. The app graph

```ts
export const app = defineApp({
  plugins: [todos],
});
```

Now:

```ts
type App = typeof app;
```

should be enough to derive the client contract.

The client knows:

```text
todos resource
todos.create input/output
todos.execute input/output
todos.delete input/output

todos.progress part
todos.result part
todos.error part
```

No parallel client declarations.

---

# 6. Resource identity

The resource declaration:

```ts
defineResource({
  schema: TodoSchema,
  key: "id",
});
```

gives Noda a canonical identity:

```text
todo:123
todo:456
```

Internally:

```ts
type ResourceRef = {
  type: "todo";
  id: string;
};
```

This identity powers:

```text
client normalization
resource subscriptions
automatic updates
cross-plugin references
thread attachments
```

---

# 7. Default resource topic

Every resource gets one automatically:

```text
resource/todo/123
```

The Todo plugin doesn't declare it.

Noda knows:

```text
Todo
id = 123
      ↓
resource/todo/123
```

Custom topics remain possible, but aren't necessary for ordinary resources.

For example later:

```ts
topics: {
  board: defineTopic(...)
}
```

but this Todo spike shouldn't need one initially.

---

# 8. HTTP reads canonical state

The split remains:

```text
HTTP
=
canonical reads / ordinary app request-response

WebSocket
=
live projection + threads + streams
```

For example:

```text
GET /api/todos
GET /api/todos/:id
```

The React route can use TanStack Start normally.

```ts
const todos = await todoRepository.list();
```

or eventually:

```ts
await noda.resources.list("todo", ...);
```

The key isn't that Noda must replace every read.

It's that whatever returns resources can normalize them into the Noda client cache.

---

# 9. The client has two transports

```ts
const client = createClient<typeof app>({
  http: httpTransport({
    baseUrl: "/api",
  }),

  realtime: websocketTransport({
    url: "/_noda",
  }),
});
```

The developer doesn't need two mental APIs.

The client can decide how each operation moves.

Conceptually:

```text
client.resources.read()
      ↓
HTTP

client.thread()
      ↓
WebSocket

resource subscription
      ↓
WebSocket
```

---

# 10. The client owns a normalized cache

Something like:

```ts
{
  entities: {
    "todo:123": {
      id: "123",
      title: "Research flights",
      status: "running"
    },

    "todo:456": {
      id: "456",
      title: "Buy milk",
      status: "pending"
    }
  }
}
```

Collections reference identities:

```ts
{
  collections: {
    "todos.list:{}": [
      "todo:123",
      "todo:456"
    ]
  }
}
```

So:

```ts
useResource("todo", "123")
```

subscribes to:

```text
cache["todo:123"]
```

not a duplicated Todo object.

---

# 11. Normal HTTP response normalization

Suppose:

```text
GET /api/todos
```

returns:

```json
[
  {
    "id": "123",
    "title": "Research flights",
    "status": "pending"
  },
  {
    "id": "456",
    "title": "Buy milk",
    "status": "pending"
  }
]
```

The client knows these are `Todo` resources and normalizes them:

```text
todo:123
todo:456
```

Collection:

```text
todos.list:{} =
  [todo:123, todo:456]
```

This means HTTP bootstrap and WebSocket updates converge into the same cache.

That is important.

---

# 12. Creating a Todo

Action:

```ts
const createTodo = defineAction({
  id: "todos.create",

  input: z.object({
    title: z.string().min(1),
    description: z.string().optional(),
  }),

  output: z.object({
    todo: TodoSchema,
  }),

  async execute(input, ctx) {
    const todo = await ctx.store.todos.create({
      title: input.title,
      description: input.description,
      status: "pending",
    });

    return { todo };
  },
});
```

Plugin author does exactly the domain work.

No:

```ts
ctx.publish(...)
ctx.invalidate(...)
ctx.socket.send(...)
```

---

# 13. Noda records resource changes automatically

The plugin store wrapper records:

```text
Todo created
```

into an invocation-local change set:

```ts
{
  resources: [
    {
      type: "todo",
      id: todo.id,
      operation: "create",
      value: todo,
    }
  ]
}
```

Action succeeds.

Then Noda commits the projection.

```text
todos.create
    ↓
store mutation
    ↓
ChangeSet
    ↓
action completes
    ↓
projection runtime
```

---

# 14. Creation doesn't automatically patch every collection

This is an important limit.

Noda can safely know:

```text
todo:123 exists
```

It cannot necessarily infer:

```text
Does todo:123 belong to
"my todos"?
"pending todos"?
"search results"?
"today's todos"?
```

So:

```text
resource creation
→ entity cache gets new entity

collection membership
→ collection invalidation
```

Server might publish:

```text
resource.created todo:123
collection.invalidated todos.list
```

Client:

```text
store todo:123
refetch GET /api/todos
```

Simple and correct.

---

# 15. Execute happens inside a Thread

This is where Noda becomes AI-native.

The user doesn't primarily do:

```ts
client.todos.execute(...)
```

Instead:

```ts
const thread = client.thread(todo.threadId);
```

Then:

```ts
thread.send({
  parts: [
    {
      type: "resource",
      resource: {
        type: "todo",
        id: todo.id,
      },
    },

    {
      type: "command",
      action: "todos.execute",
      input: {
        todo: {
          type: "todo",
          id: todo.id,
        },
      },
    },
  ],
});
```

That becomes a durable user message.

---

# 16. Why the command is a Message Part

Because then the Thread captures actual work:

```text
THREAD

USER
├─ Todo: Research flights
└─ Execute this Todo

ASSISTANT
├─ Action: todos.execute
├─ Progress: Starting
├─ Progress: Researching
├─ Progress: Comparing
└─ Result: ...
```

The thread isn't merely chat history.

It is:

> **the durable interaction history of application work.**

---

# 17. The thread runtime invokes the action

Server receives:

```text
thread.send
```

Then:

```text
validate UserMessage
        ↓
persist UserMessage
        ↓
create AssistantMessage
        ↓
resolve command part
        ↓
runtime.invoke("todos.execute")
        ↓
action runs
```

Internally it can attach:

```text
threadId
assistantMessageId
actionCallId
principal
organizationId
abort signal
```

but the action only sees its composed execution context.

---

# 18. AI is supplied as ordinary context

This is crucial.

Noda does **not** define:

```ts
ctx.ai.generateText(...)
```

unless the application chooses that abstraction.

Maybe this app uses Vercel AI SDK.

Application defines:

```ts
const inferenceContext =
  defineContextProvider({
    async resolve() {
      return {
        inference: {
          streamTodo(todo: Todo) {
            return executeUsingVercelAI(todo);
          },
        },
      };
    },
  });
```

Then:

```ts
const executeTodoContext = composeActionContext(
  inferenceContext,
  threadContext(),
);
```

Action gets:

```ts
ctx.inference
ctx.thread
```

because the application composed those facilities.

Noda doesn't know what `inference` means.

That's a strong property.

---

# 19. `todos.execute`

Something like:

```ts
const executeTodo = defineAction({
  id: "todos.execute",

  context: executeTodoContext,

  input: z.object({
    todo: resourceRef("todo"),
  }),

  output: z.object({
    todo: TodoSchema,
    summary: z.string(),
  }),

  async execute(input, ctx) {
    let todo =
      await ctx.store.todos.get(input.todo.id);

    todo = await ctx.store.todos.update(todo.id, {
      status: "running",
    });

    await ctx.thread.write(
      todos.parts.progress({
        todoId: todo.id,
        progress: 0.05,
        message: "Starting task",
      }),
    );

    const source =
      await ctx.inference.streamTodo(todo);

    // more below...

    return {
      todo,
      summary: "...",
    };
  },
});
```

Still:

```text
no WebSocket
no Redis stream
no Vercel SDK dependency in Noda
```

---

# 20. AI library returns a native stream

Suppose `streamTodo()` returns:

```ts
ReadableStream<ExecutionChunk>
```

where:

```ts
type ExecutionChunk =
  | {
      type: "progress";
      progress: number;
      message: string;
    }
  | {
      type: "result";
      summary: string;
    };
```

This could come from:

```text
Vercel AI SDK
TanStack AI
Mastra
custom code
another service
```

Noda doesn't care.

---

# 21. Parse before entering Noda

Provider data is untrusted until validated.

```ts
const ExecutionChunkSchema =
  z.discriminatedUnion("type", [
    z.object({
      type: z.literal("progress"),
      progress: z.number(),
      message: z.string(),
    }),

    z.object({
      type: z.literal("result"),
      summary: z.string(),
    }),
  ]);
```

Then:

```ts
const validated =
  source.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        controller.enqueue(
          ExecutionChunkSchema.parse(chunk),
        );
      },
    }),
  );
```

Now we have:

```text
provider output
      ↓
schema validation
      ↓
trusted execution stream
```

---

# 22. Map provider data into Noda Parts

Then:

```ts
for await (const chunk of streamIterator(validated)) {
  if (chunk.type === "progress") {
    await ctx.thread.write(
      todos.parts.progress({
        todoId: todo.id,
        progress: chunk.progress,
        message: chunk.message,
      }),
    );
  }

  if (chunk.type === "result") {
    summary = chunk.summary;

    await ctx.thread.write(
      todos.parts.result({
        todoId: todo.id,
        summary,
      }),
    );
  }
}
```

The model/library produced provider-specific chunks.

The application converts those into **application semantics**.

That's exactly where the boundary should be.

---

# 23. Noda itself can expose `ReadableStream`

The Thread runtime should also expose a Web API stream.

For example:

```ts
const stream =
  client.thread(threadId).stream();
```

returns:

```ts
ReadableStream<AppThreadEvent>
```

where `AppThreadEvent` is inferred from the application graph.

Now the low-level client can do:

```ts
const reader = stream.getReader();

while (true) {
  const { value, done } = await reader.read();

  if (done) break;

  // value is parsed and typed
}
```

---

# 24. Server-side Thread writing

Internally:

```ts
ctx.thread.write(part)
```

should validate:

```text
part exists in application registry
part payload satisfies its schema
thread is writable by this context
message is still active
```

Only after that does Noda turn it into a protocol frame.

---

# 25. Protocol envelope

Something minimal:

```ts
const ThreadPartFrame = z.object({
  protocol: z.literal("noda/1"),

  type: z.literal("thread.part"),

  threadId: z.string(),
  messageId: z.string(),
  partId: z.string(),

  partType: z.string(),

  sequence: z.number(),

  data: z.unknown(),
});
```

The envelope tells us **how** to deliver.

The plugin schema tells us **what** `data` means.

---

# 26. Double validation

Server:

```text
plugin output
    ↓
Part schema
    ↓
Protocol envelope schema
    ↓
serialize
```

Client:

```text
network bytes
    ↓
Protocol envelope schema
    ↓
lookup partType
    ↓
Plugin part schema
    ↓
typed AppPart
```

This is worth being strict about.

TypeScript gives DX.

Runtime schemas give trust.

---

# 27. WebSocket multiplexing

One browser connection:

```text
ws://app/_noda
```

contains:

```text
thread/abc
resource/todo/123
resource/todo/456
```

Client isn't opening separate sockets.

Frames carry logical scope:

```ts
{
  type: "thread.part",
  threadId: "abc",
  ...
}
```

or:

```ts
{
  type: "resource.updated",
  resource: {
    type: "todo",
    id: "123"
  },
  ...
}
```

The SDK routes them to the right consumers.

---

# 28. Redis's role

For the spike I would use Redis for three jobs.

### Todo persistence

```text
todo:{org}:{id}
```

### Thread persistence / ordered stream

```text
thread:{id}
thread:{id}:stream
```

### Distributed realtime backplane

Server A can publish an update that reaches clients connected to Server B.

---

# 29. Redis Streams fit Threads particularly well

Example:

```text
thread:thread_1:stream
```

entries:

```text
message.started
message.part
message.part
message.part
message.completed
```

Redis gives us:

```text
ordered IDs
replay
resume cursor
```

Exactly what Thread streams need.

---

# 30. Reconnect

Client saw:

```text
sequence/cursor = 153
```

Connection dies.

On reconnect:

```ts
{
  type: "topic.join",
  topic: "thread/thread_1",
  cursor: "153"
}
```

Runtime replays everything after 153 and then switches to live consumption.

From React's perspective:

```text
nothing special happened
```

That's framework plumbing.

---

# 31. Automatic resource projection during execution

Inside `todos.execute`:

```ts
await ctx.store.todos.update(todo.id, {
  status: "running",
});
```

Noda's store wrapper records:

```ts
{
  resource: "todo",
  id: todo.id,
  operation: "update",
  value: updatedTodo
}
```

Action doesn't publish anything.

At the correct lifecycle boundary:

```text
ChangeSet
    ↓
projection runtime
    ↓
resource/todo/123
```

Client updates normalized cache.

---

# 32. This gives two simultaneous UI projections

User is watching the thread:

```text
Starting task...
Searching...
Comparing...
```

Meanwhile another component renders:

```tsx
<TodoStatus todoId="123" />
```

It changes:

```text
pending
   ↓
running
   ↓
completed
```

without that component knowing anything about the thread.

This is a very important Todo test.

---

# 33. The action completes

After AI work:

```ts
todo = await ctx.store.todos.update(todo.id, {
  status: "completed",
});

return {
  todo,
  summary,
};
```

Thread runtime can also update the Action Part:

```text
todos.execute
running
   ↓
completed
```

And then:

```text
AssistantMessage.completed
```

gets persisted.

---

# 34. What the Thread looks like

Eventually:

```text
THREAD

USER
┌────────────────────────────────────┐
│ Resource                           │
│ Todo: Research holiday flights     │
└────────────────────────────────────┘

┌────────────────────────────────────┐
│ Command                            │
│ Execute Todo                       │
└────────────────────────────────────┘


ASSISTANT

┌────────────────────────────────────┐
│ Action                             │
│ todos.execute           Completed  │
└────────────────────────────────────┘

┌────────────────────────────────────┐
│ Progress                           │
│ Starting task                 5%   │
└────────────────────────────────────┘

┌────────────────────────────────────┐
│ Progress                           │
│ Searching available flights   40%  │
└────────────────────────────────────┘

┌────────────────────────────────────┐
│ Progress                           │
│ Comparing routes              80%  │
└────────────────────────────────────┘

┌────────────────────────────────────┐
│ Result                             │
│ Found three suitable options...    │
└────────────────────────────────────┘
```

That's much richer than text token streaming.

---

# 35. React API

Ideally:

```tsx
const thread = useThread({
  id: todo.threadId,
});
```

returns:

```ts
{
  messages,
  status,
  send,
  stop,
  error
}
```

Then:

```tsx
{thread.messages.map(message => (
  <Message key={message.id}>
    {message.parts.map(part => (
      <PartRenderer
        key={part.id}
        part={part}
        renderers={renderers}
      />
    ))}
  </Message>
))}
```

---

# 36. Typed custom renderers

Application:

```tsx
const renderers =
  definePartRenderers<typeof app>({
    "todos.progress": TodoProgress,
    "todos.result": TodoResult,
  });
```

`TodoProgress` receives:

```ts
{
  todoId: string;
  progress: number;
  message: string;
}
```

automatically inferred.

If developer writes:

```tsx
"todos.progess"
```

typo → compile error.

Wrong props → compile error.

Wire data still gets runtime validation.

---

# 37. Resource React API

```tsx
const todo = useResource({
  type: "todo",
  id: todoId,
});
```

Underneath:

```text
normalized cache lookup
        +
resource topic subscription
```

So a component can be completely independent of the Thread.

---

# 38. List React API

Something like:

```tsx
const todos = useCollection("todos.list", {});
```

Initial read:

```text
HTTP
```

Updates to existing Todos:

```text
normalized resource projection
```

Create/delete:

```text
collection invalidation
→ HTTP refetch
```

That's enough for v1.

Don't build a magical query dependency system yet.

---

# 39. Deleting a Todo

Plugin code:

```ts
const deleteTodo = defineAction({
  id: "todos.delete",

  input: z.object({
    todo: resourceRef("todo"),
  }),

  output: z.object({
    deleted: z.literal(true),
  }),

  async execute(input, ctx) {
    await ctx.store.todos.delete(input.todo.id);

    return {
      deleted: true,
    };
  },
});
```

ChangeSet:

```text
todo:123 deleted
```

Projection:

```text
resource.deleted todo:123
```

Client:

```text
remove cache["todo:123"]
invalidate todos.list
```

Again, plugin writes no realtime code.

---

# 40. The complete flow

This is the architecture in one diagram:

```text
                         TODO APP
                            │
            ┌───────────────┴───────────────┐
            │                               │
           HTTP                         WebSocket
            │                               │
      canonical reads                 live protocol
            │                               │
            ▼                               ▼
      Normalized Cache ◄──────── Resource Projections
            │                               ▲
            │                               │
            ▼                               │
           React                            │
                                            │
                                       ChangeSet
                                            ▲
                                            │
                                      Action Runtime
                                            │
                           ┌────────────────┼───────────────┐
                           │                │               │
                           ▼                ▼               ▼
                         Store            Thread          Context
                           │                │               │
                           │          typed Parts           │
                           │                │               ▼
                           │                │        arbitrary inference
                           │                │
                           └────────────────┴───────────────┐
                                                           │
                                                       Todo Plugin
```

---

# 41. And the inference stack is outside

Could be:

```text
Vercel AI SDK
      │
ReadableStream
      │
      ▼
Todo plugin
```

or:

```text
TanStack AI
      │
ReadableStream
      │
      ▼
Todo plugin
```

or:

```text
Mastra
      │
agent stream
      │
adapter
      │
ReadableStream
      ▼
Todo plugin
```

or:

```text
Custom inference server
      │
fetch()
      │
ReadableStream
      ▼
Todo plugin
```

Everything below the plugin remains the same.

That is the differentiation in executable form.

---

# 42. The core Noda package needs surprisingly little

For this Todo spike:

```text
defineApp
definePlugin

defineResource
defineAction
definePart
defineTopic

defineContextProvider
composeActionContext

createRuntime

ThreadRuntime
ProjectionRuntime
TopicRuntime

ResourceChangeSet

createClient
NormalizedCache

ReadableStream integration

WebSocket protocol
Node ws adapter

useThread
useResource
useCollection
PartRenderer
```

That's enough.

---

# 43. Things Noda explicitly does not provide

This should be in the README very early:

```text
Noda does not provide:

- models
- model routing
- prompt APIs
- agents
- embeddings
- vector stores
- inference providers
```

Instead:

> **Bring whatever intelligence stack you want. Noda provides the application runtime around it.**

That's clean.

---

# 44. The Todo acceptance criteria

I would make these the actual spike requirements.

### Plugin portability

`todosPlugin` contains no imports from:

```text
TanStack Start
React
ws
Node HTTP
```

### Inference portability

Replace Vercel AI SDK with a fake `ReadableStream` without changing Noda.

### Automatic realtime

This:

```ts
await ctx.store.todos.update(...)
```

causes subscribed clients to update without explicit publish calls.

### Thread streaming

`todos.execute` can emit typed rich parts incrementally.

### Runtime validation

Invalid part payload is rejected server-side.

Malformed network payload is rejected client-side.

### Reconnect

Browser disconnects mid-run and resumes thread from cursor.

### Normalized state

Two components rendering Todo 123 observe the same canonical cached object/state.

### Transport split

Initial reads work over HTTP even if WebSocket is disconnected.

### No AI dependency

Todo create/read/delete and Threads still work with no AI library installed.

If the spike passes those tests, we have proved most of the architectural thesis.

---

## The Todo app now becomes a much better demonstration of what Noda actually is

The interesting demo isn't:

> “Look, an AI completed a Todo.”

It is:

> **“Look: I used whatever AI library I wanted, wrote ordinary plugin/domain code, and Noda turned it into a typed, realtime, resumable, thread-based application with synchronized client state.”**

That is the actual product.

And the really nice thing is that if we remove the AI call entirely and have `todos.execute` run deterministic code, **everything else still works unchanged**. That is probably the strongest sanity check for the architecture.
