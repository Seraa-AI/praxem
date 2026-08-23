# Noda

**AI SDKs solve inference. Noda solves the application around it.**

Noda provides the application primitives around AI — actions, resources, threads,
typed parts, realtime projection and typed clients. Bring your own model stack.

Noda does **not** provide models, model routing, prompt APIs, agents, embeddings,
vector stores or inference providers. It never imports one.

## The model

```text
Resource   what exists and has stable identity
Action     a self-contained unit of domain work
Thread     the durable interaction around that work
Part       typed content rendered inside a message
Topic      a live projection scope
Context    the facilities available while an action executes
Plugin     a unit of domain capability
```

## Workspace

| Path                | Package          | What it is                                                |
| ------------------- | ---------------- | --------------------------------------------------------- |
| `packages/core`     | `@noda/core`     | Plugins, actions, resources, parts, threads, projection   |
| `packages/protocol` | `@noda/protocol` | Wire frames, codec, error codes                           |
| `packages/client`   | `@noda/client`   | Normalized cache, topic manager, thread state, transports |
| `packages/react`    | `@noda/react`    | Provider, hooks, typed part rendering                     |
| `packages/node-ws`  | `@noda/node-ws`  | Node `/_ai` upgrade handling and socket sessions          |
| `apps/todo-start`   | `todo-start`     | Reference app on TanStack Start + Node                    |

```bash
pnpm install
pnpm dev        # packages in watch mode + todo-start on :3010
pnpm build
pnpm test
pnpm typecheck
```

## What a plugin looks like

```ts
const executing = actionsWith(
  composeActionContext(storeContext<TodoStores>(), threadContext(todoParts), inference),
)

const executeTodo = executing({
  describe: 'Execute a Todo and narrate the work as it happens.',
  input: z.object({ todo: resourceRef('todo') }),
  output: z.object({ todo: TodoSchema, summary: z.string() }),
  execute: async (input, ctx) => {
    const todo = await ctx.store.todos.update(input.todo.id, { status: 'running' })

    for await (const chunk of validatedChunks(await ctx.inference.executeTodo(todo))) {
      await ctx.thread.write(todoParts.progress({ todoId: todo.id, ...chunk }))
    }

    return { todo: await ctx.store.todos.update(todo.id, { status: 'completed' }), summary }
  },
})
```

No `ctx.publish()`, no cache invalidation, no socket sends. The store mutation is
recorded and projected to every subscriber; the thread write is validated, persisted
and streamed. `ctx.inference` is whatever the **application** injected — the runtime
has no idea what it is.

For how it works inside, read [docs/internals.md](./docs/internals.md). For why it
is shaped this way, read [docs/ideas](./docs/ideas/README.md).

## Invariants worth keeping

1. **Actions return results, never continuations.** The same action works from a
   thread, a direct call or a job. Outside a thread the writer is a no-op sink.
2. **Context is composed, not declared.** `actionsWith(composeActionContext(...))`
   gives compile-time failure when an action reaches for a facility it wasn't given.
3. **Nothing uncommitted is published.** Changes project at commit boundaries by
   default (`projection: 'on-commit'`), or at action end for transactional stores.
4. **The app owns its topic vocabulary.** The protocol treats a topic as an opaque
   string; the runtime derives identity topics from declared resources.
5. **Plugins know nothing about transport.** No TanStack, no `ws`, no Node HTTP,
   no React, no AI SDK anywhere in `src/todos`.
6. **Validate at both ends.** Part payloads are checked against their schema before
   they are persisted, and again before the client renders them.

## Transport split

| Transport | Carries                                                                  |
| --------- | ------------------------------------------------------------------------ |
| HTTP      | Canonical reads, ordinary request/response actions                       |
| WebSocket | Threads, message parts, topic membership, resource updates, cancellation |

One socket per client, many logical topics multiplexed over it.

## Spike status

Working end to end in `apps/todo-start`:

- create / list / read over HTTP, with server-side validation
- execute inside a thread, streaming typed progress parts
- automatic resource projection — a second client watching a Todo sees
  `pending → running → completed` without joining the thread
- disconnect mid-run and replay from a cursor with no duplicates
- collection invalidation answered by a canonical refetch
- a deliberately fake inference stack, swappable in one file

Verified by hand in two browser windows: adds, deletes, and status changes made
in one window arrive in the other over the socket, with a live connection badge
on both.

Not built yet: Redis persistence and backplane (the in-memory implementations sit
behind the interfaces they'll replace), a production Node server for `vite build`
output, approvals/human-pause parts, and permissions beyond a minimal principal.

## Licence

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
