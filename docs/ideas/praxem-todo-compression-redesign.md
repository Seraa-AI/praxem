# Todo plugin compression redesign

Status: target developer experience and runtime gap analysis, not an implementation specification.

## Purpose

The Todo plugin is Praxem's compression test. It should demonstrate that a developer can express domain state, domain capabilities, work, and typed work output without understanding transaction topology, projection timing, thread routing, or retry machinery.

This document rewrites the current Todo plugin “on paper” using the intended Resource, Action, Thread, and Part vocabulary. It then identifies the internal guarantees Praxem must add before that simpler plugin can be correct.

The goal is not fewer lines at any cost. Domain validation and meaningful transitions should remain visible. Runtime coordination should disappear from plugin code.

## 1. What is wrong with the current reference plugin?

The current plugin is technically instructive but architecturally backwards as a reference application. Its comments explain why the developer must understand Praxem internals:

- `start` must be a nested invocation so `running` projects before `execute` completes;
- `fail` must be a nested invocation so the failed state survives rollback;
- step execution manually changes `threadId` so each Todo receives its own transcript;
- scheduling manually supplies a thread and idempotency key;
- plugin code reasons about separate commit boundaries;
- success mutates the store directly while failure invokes another Action;
- nested action output is cast because `ctx.invoke` is stringly typed;
- every Todo owns a Thread even when no threaded work exists.

Those comments are valuable evidence, but they should not describe the final developer experience.

The correction is not to hide the comments. It is to make the runtime knowledge unnecessary.

## 2. Domain decisions that should remain

The Todo domain genuinely cares about these facts:

- a Todo has a title, optional description, status, and optional parent;
- a Todo can be created, edited, moved, completed, reopened, or deleted;
- a Todo cannot parent itself;
- this demo permits only one level of steps;
- executing a Todo changes it from pending to running, then completed or failed;
- executing a parent runs its steps in order;
- execution may produce progress, text, a result summary, or a failure;
- a Todo execution may be scheduled for later.

These rules should stay explicit even if they require several Actions.

## 3. Runtime mechanics that should disappear

The plugin should not need to know:

- which Action opens a new transaction;
- whether a child Action shares or separates a commit boundary;
- how a failed parent affects already committed child transitions;
- how invocation, trace, principal, organization, and thread context propagate;
- which topic a Todo projects to;
- when collection membership is invalidated;
- how a Thread event reaches another process;
- how scheduled execution is transported;
- which request key prevents a job from running twice;
- how reconnect replays Parts;
- how a transient progress Part is compacted;
- how an Action resumes after a worker crashes.

Those guarantees belong inside Praxem.

## 4. Target Resource model

The Todo Resource should contain Todo domain state—not runtime routing state:

```ts
const TodoSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().optional(),
  status: z.enum(['pending', 'running', 'completed', 'failed']),
  parentId: z.string().optional(),
  summary: z.string().optional(),
  scheduledFor: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
```

`threadId` is intentionally absent.

A Todo may exist and be manipulated without threaded work. An execution Thread is associated with a particular run, not permanently owned by the Todo.

The runtime may maintain relationships such as:

```text
Invocation inv_123
  acts on: todo_42
  thread: thread_9
```

That causal relationship is runtime state. It does not need to become a field on every Todo.

If the product later needs a canonical “discussion thread for this Todo,” that is a separate product decision and may legitimately add a domain relationship. It should not be required merely to make execution streaming work.

## 5. Target Parts

Parts describe the execution experience:

```ts
const todoParts = {
  progress: definePart({
    describe: 'Current Todo execution progress.',
    retention: 'latest',
    schema: z.object({
      todoId: z.string(),
      progress: z.number().min(0).max(1),
      message: z.string(),
    }),
  }),

  result: definePart({
    describe: 'The durable result of executing a Todo.',
    retention: 'durable',
    schema: z.object({
      todoId: z.string(),
      summary: z.string(),
    }),
  }),

  failure: definePart({
    describe: 'Why Todo execution failed.',
    retention: 'durable',
    schema: z.object({
      todoId: z.string(),
      message: z.string(),
    }),
  }),
}
```

`retention` is semantic:

- `latest`: only the most recent meaningful state must survive reconnect and compaction;
- `durable`: the completed Thread history must retain the Part;
- `ephemeral`, if added later: delivery is best effort and replay is unnecessary.

The plugin states what the experience means. Praxem selects storage, replay, and compaction mechanics.

The existing `transient: true` is directionally correct, but `latest` better expresses a progress indicator: reconnect should ideally recover current progress without retaining every historical update.

## 6. Target plugin shape

The desired plugin should read approximately like this:

```ts
export function createTodosPlugin({ inference }: TodosPluginOptions) {
  return definePlugin({
    id: 'todos',

    store: createTodoStore,

    resources: (resource) => ({
      todo: resource({
        schema: TodoSchema,
        key: 'id',
        describe: 'A unit of work to be done.',
        list: listTodos,
        resolve: resolveTodos,
      }),
    }),

    parts: todoParts,

    actions: (action) => {
      const actions = {
        list: action({/* domain query */}),
        get: action({/* domain lookup */}),
        create: action({/* domain creation */}),
        setDescription: action({/* domain transition */}),
        complete: action({/* domain transition */}),
        reopen: action({/* domain transition */}),
        move: action({/* domain transition */}),
        delete: action({/* domain transition */}),

        start: action({/* PENDING → RUNNING */}),
        finish: action({/* RUNNING → COMPLETED */}),
        fail: action({/* RUNNING → FAILED */}),

        schedule: action({/* schedule execution */}),

        execute: action.with(threadContext(todoParts)).with(inference)({/* orchestration */}),
      }

      return actions
    },
  })
}
```

The precise factory syntax may need adjustment to support typed self-reference. The important property is that orchestration invokes Action objects, not string IDs.

## 7. Target domain Actions

CRUD-like Actions should remain ordinary and unsurprising.

### Create

```ts
const create = action({
  describe: 'Create a Todo.',
  input: CreateTodoSchema,
  output: z.object({ todo: TodoSchema }),
  returns: { todo: resources.todo },

  async execute(input, ctx) {
    if (input.parentId) {
      const parent = await ctx.store.todos.require(input.parentId)

      if (parent.parentId) {
        throw errors.badRequest('A step cannot have steps of its own.')
      }
    }

    return {
      todo: await ctx.store.todos.create({
        title: input.title,
        description: input.description,
        parentId: input.parentId,
      }),
    }
  },
})
```

There is no Thread creation. Praxem observes the Resource mutation through its store integration and derives committed Resource and collection projections.

### Start

```ts
const start = action({
  describe: 'Mark a Todo execution as running.',
  input: TodoRefInput,
  output: z.object({ todo: TodoSchema }),
  returns: { todo: resources.todo },

  async execute({ todo }, ctx) {
    return {
      todo: await ctx.store.todos.update(todo.id, {
        status: 'running',
        scheduledFor: undefined,
      }),
    }
  },
})
```

The only explanation needed is domain-level: execution has started.

### Finish

```ts
const finish = action({
  describe: 'Record successful Todo execution.',
  input: z.object({
    todo: resourceRef('todo'),
    summary: z.string(),
  }),
  output: z.object({ todo: TodoSchema }),
  returns: { todo: resources.todo },

  async execute({ todo, summary }, ctx) {
    return {
      todo: await ctx.store.todos.update(todo.id, {
        status: 'completed',
        summary,
      }),
    }
  },
})
```

### Fail

```ts
const fail = action({
  describe: 'Record failed Todo execution.',
  input: z.object({
    todo: resourceRef('todo'),
    message: z.string(),
  }),
  output: z.object({ todo: TodoSchema }),
  returns: { todo: resources.todo },

  async execute({ todo, message }, ctx) {
    return {
      todo: await ctx.store.todos.update(todo.id, {
        status: 'failed',
        summary: message,
      }),
    }
  },
})
```

`start`, `finish`, and `fail` are separate because they are meaningful durable domain transitions—not because the plugin knows how nested transactions work.

## 8. Target execution Action

The orchestration should express the Todo lifecycle and work experience:

```ts
const execute = action.with(threadContext(todoParts)).with(inference)({
  describe: 'Execute a Todo and narrate the work.',
  input: TodoRefInput,
  output: z.object({
    todo: TodoSchema,
    summary: z.string(),
  }),
  returns: { todo: resources.todo },

  async execute(input, ctx) {
    const { todo } = await ctx.invoke(actions.start, input)

    try {
      const steps = await ctx.store.todos.list({
        parentId: todo.id,
      })

      const summary = steps.length ? await executeSteps(steps, ctx) : await executeLeaf(todo, ctx)

      const completed = await ctx.invoke(actions.finish, {
        todo: input.todo,
        summary,
      })

      await ctx.thread.write(
        todoParts.result({
          todoId: todo.id,
          summary,
        }),
      )

      return {
        todo: completed.todo,
        summary,
      }
    } catch (error) {
      const message = publicErrorMessage(error)

      await ctx.invoke(actions.fail, {
        todo: input.todo,
        message,
      })

      await ctx.thread.write(
        todoParts.failure({
          todoId: todo.id,
          message,
        }),
      )

      throw error
    }
  },
})
```

The code communicates only domain and experience semantics:

```text
start
perform work
finish or fail
show the outcome
```

There are no thread IDs, projection modes, transaction options, or output casts.

## 9. Target step execution

Executing a parent Todo should not assume every child permanently owns a Thread. By default, child work continues in the current causal Thread:

```ts
async function executeSteps(steps: Todo[], ctx: ExecuteContext) {
  for (const [index, step] of steps.entries()) {
    await ctx.thread.write(
      todoParts.progress(
        {
          todoId: step.id,
          progress: index / steps.length,
          message: `Step ${index + 1} of ${steps.length}: ${step.title}`,
        },
        { id: `step:${step.id}` },
      ),
    )

    await ctx.invoke(actions.execute, {
      todo: resources.todo.ref(step.id),
    })
  }

  return `Ran ${steps.length} step${steps.length === 1 ? '' : 's'}.`
}
```

The nested Action inherits principal, organization, cancellation, trace, and current Thread structurally. The parent invocation is recorded automatically.

This produces one coherent transcript for the plan execution. If the product later needs each step to run as separate work with its own Thread, that should be expressed as a semantic work boundary—not by manually routing `threadId`:

```ts
await ctx.invoke(actions.execute, input, {
  work: 'new-thread',
})
```

This syntax is illustrative, not yet endorsed. Before adding it, Praxem needs a concrete product case and a clear definition of new-root work. The default should be causal inheritance.

## 10. Target inference loop

Provider integration remains application-owned and runtime-agnostic:

```ts
async function executeLeaf(todo: Todo, ctx: ExecuteContext) {
  const progressId = `todo:${todo.id}:progress`
  const answerId = `todo:${todo.id}:answer`
  let answered = false
  let summary = ''

  await ctx.thread.write(
    todoParts.progress(
      {
        todoId: todo.id,
        progress: 0.05,
        message: 'Starting task',
      },
      { id: progressId },
    ),
  )

  const source = await ctx.inference.executeTodo(todo)

  for await (const chunk of validatedChunks(source)) {
    ctx.signal.throwIfAborted()

    switch (chunk.type) {
      case 'text':
        await ctx.thread.text(chunk.delta, { id: answerId })
        answered = true
        break

      case 'progress':
        if (!answered) {
          await ctx.thread.write(
            todoParts.progress(
              {
                todoId: todo.id,
                progress: chunk.progress,
                message: chunk.message,
              },
              { id: progressId },
            ),
          )
        }
        break

      case 'result':
        summary = chunk.summary
        break
    }
  }

  return summary
}
```

This loop is legitimate plugin code. It interprets inference output and chooses how work should appear. It contains no transport or persistence mechanics.

## 11. Scheduling

“Run this Todo later” is domain-significant. BullMQ, Temporal, leases, queue payloads, and retry fencing are not.

A typed semantic API is reasonable:

```ts
const schedule = action({
  describe: 'Run a Todo later.',
  input: z.object({
    todo: resourceRef('todo'),
    runsAt: z.string().datetime(),
  }),
  output: z.object({
    todo: TodoSchema,
    invocationId: z.string(),
  }),
  returns: { todo: resources.todo },

  async execute(input, ctx) {
    const todo = await ctx.store.todos.require(input.todo.id)

    const scheduled = await ctx.schedule(
      actions.execute,
      { todo: input.todo },
      { at: input.runsAt },
    )

    return {
      todo: await ctx.store.todos.update(todo.id, {
        scheduledFor: input.runsAt,
      }),
      invocationId: scheduled.invocationId,
    }
  },
})
```

This is only acceptable if Praxem guarantees that the scheduled Invocation and Todo transition commit together. The present sequence of enqueueing first and mutating second is a dual-write failure window.

The developer expresses “execute this Action at this time.” Praxem must internally provide:

- a durable invocation record;
- atomic scheduling intent with the domain transition;
- runner submission after commit;
- a stable invocation identity used as the idempotency key;
- context reconstruction at execution time;
- retry fencing and cancellation;
- creation or association of a work Thread only when the chosen surface requires one.

If Praxem cannot make the scheduled invocation and domain mutation atomic for a backend, it must reject the operation or clearly weaken the guarantee. It must not silently claim durable scheduling.

## 12. Required semantics of nested `invoke`

The target plugin depends on a precise distinction:

```text
ordinary function call
  = implementation inside the current Action attempt

ctx.invoke(declaredAction)
  = a separately identified domain Action invocation
```

The proposed default semantics are:

1. A child receives a new invocation ID.
2. It records `parentInvocationId` and shares `rootInvocationId`.
3. It inherits principal, organization, authorization context, cancellation, trace, and current Thread.
4. Its input and output are statically inferred from the Action object and validated at runtime.
5. It is a separately durable domain transition.
6. Once committed, its domain state is not rolled back because a later parent phase fails.
7. A retry of the parent observes the existing child invocation or uses a deterministic child key rather than duplicating it.
8. Its projections derive from its committed changes automatically.

This default makes `start`, `finish`, and `fail` understandable in domain terms.

It also introduces a real question: deterministic replay of child invocations. A parent retry must not produce two `start` transitions. Praxem needs a structural child key derived from the parent invocation and invocation site, or an equivalent durable orchestration mechanism.

That problem belongs inside the invocation runtime. Asking every plugin author for idempotency keys would recreate the leak.

## 13. Failure ordering

The target failure path contains two durable facts:

```text
Todo became failed
Thread observed a failure
```

Praxem must define their ordering and recovery behavior.

The desired semantic outcome is:

```text
execute work fails
    ↓
fail Action commits Todo=failed
    ↓
failure Part becomes durable
    ↓
execute invocation ends failed
```

A crash after the failed Todo commits but before the Part is finalized must resume finalization without executing the model again. This requires the parent invocation to record its phase and child relationship durably.

The plugin should not need `afterRollback`, a second transaction mode, or manual outbox calls to achieve this.

## 14. Projection behavior

Every committed Resource change should automatically produce:

- a versioned full Resource snapshot or tombstone;
- invalidation of declared dependent collections;
- a durable projection record tied to the actual invocation;
- idempotent, retryable delivery.

For example, moving a Todo should result in:

```text
todo updated
old parent collection invalidated
new parent collection invalidated
root collection invalidated when relevant
```

The store integration already knows the old and new Resource values. It should derive the affected collections. The Action should not publish or invalidate them manually.

The required commit boundary is:

```text
domain mutation
+ Resource version
+ ChangeSet
+ projection intent
+ invocation state
────────────────────
one atomic commit
```

Only projection delivery occurs afterward.

## 15. Runtime gaps exposed by the rewrite

| Target developer experience                      | Current limitation                                                    | Required internal correction                                           |
| ------------------------------------------------ | --------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Invoke an Action object                          | `ctx.invoke` accepts a string and returns `unknown`                   | Typed Action references and inferred input/output                      |
| Child context inherits structurally              | Thread inheritance can be manually overridden by `threadId`           | Causal context object and explicit new-root semantics                  |
| Child domain transitions remain durable          | Correctness currently depends on transaction implementation knowledge | Defined child invocation commit and retry semantics                    |
| Failed execution projects `Todo=failed`          | Store mutation and ChangeSet can diverge on throw                     | Atomic mutation, invocation, and outbox commit                         |
| Todo has no permanent Thread                     | Current schema stores `threadId` for every Todo                       | Invocation-to-Resource/Thread relationships in runtime state           |
| Progress has `latest` retention                  | Current API only has transient versus durable                         | Semantic Part retention and compaction                                 |
| Scheduling and Todo state agree                  | Queue submission and store update are two writes                      | Durable scheduled invocation in the commit adapter                     |
| Retried parent does not repeat children          | No structural child replay/fencing model                              | Durable child invocation identity                                      |
| Resource output is typed without strings         | `returns` uses Resource type names                                    | Resource definition references in declarations                         |
| Store `require` is typed and standardized        | Plugins repeat not-found checks                                       | Optional Resource repository convenience, without hiding domain policy |
| Thread output survives worker/process boundaries | Backplane exists but ordering and backpressure are incomplete         | Ordered, bounded, resumable Thread delivery                            |

## 16. Internal implementation priorities

The target plugin should not be implemented by adding more public coordination APIs. Implement the missing guarantees below the boundary.

### Phase 1: typed causal invocation

- Let `ctx.invoke` accept an Action object.
- Infer child input and output types.
- Introduce internal `CausalContext` containing root, parent, principal, organization, Thread, trace, and cancellation references.
- Inherit it structurally.
- Remove `threadId` from the normal nested invocation API.
- Define an internal distinction between continuing current work and starting a new root.

### Phase 2: honest commit semantics

- Stop mutating canonical storage before Action success unless the backend transaction can roll it back.
- Add a commit adapter that atomically persists domain changes, versions, projection intent, and invocation state.
- Ensure output validation happens before commit.
- Make committed child transitions independently recoverable.
- Tie projection records to the real invocation ID.

### Phase 3: durable invocation graph

- Persist root and parent invocation relationships.
- Give nested invocation sites stable identities for retry deduplication.
- Resume committed children without rerunning them.
- Resume parent finalization after crashes.
- Make cancellation phase-aware.

### Phase 4: Thread semantics

- Associate Threads with work invocations rather than all Resources.
- Add semantic Part retention (`durable`, `latest`, and possibly `ephemeral`).
- Make Part identity deterministic where updates replace earlier state.
- Preserve ordered replay and bound memory/backpressure.
- Authorize Thread creation, join, send, stop, and replay consistently.

### Phase 5: durable scheduling

- Persist a scheduled invocation as Praxem state before runner submission.
- Atomically connect it to the scheduling Action's commit.
- Let runners transport only invocation identity.
- Use invocation identity for fencing and idempotency.
- Reconstruct execution context when the worker claims it.

### Phase 6: rewrite the reference plugin

Only after the guarantees exist:

- remove `threadId` from `TodoSchema` and `CreateTodo`;
- replace string nested Action calls with typed references;
- remove output casts;
- remove transaction and projection explanations;
- let child steps inherit the current work Thread;
- use semantic Part retention;
- make scheduling atomic;
- reduce comments to domain explanations.

## 17. Acceptance tests

The redesigned plugin is not correct merely because it is shorter. It must pass failure-oriented tests.

### Domain and actor parity

- A UI, agent tool, API, automation, and worker invoke the same `complete` Action.
- Authorization and validation are identical across all actors.
- A Todo can be created and completed without creating a Thread.
- Executing through a Thread produces typed Parts without changing the Todo schema.

### Invocation lifecycle

- `start` commits and projects before long-running work continues.
- Successful work commits `finish` exactly once.
- Failed work commits `fail` exactly once.
- A malformed Action output commits no domain mutation.
- A parent failure does not roll back an already committed child transition.
- Retrying a parent does not duplicate a committed child invocation.

### Crash recovery

Inject crashes after each boundary:

```text
after child creation
after child claim
after start commit
after model completion
after finish/fail commit
after projection intent
after Thread Part persistence
before parent completion
```

After recovery, domain state, invocation state, Thread history, and projections must converge without re-executing committed work.

### Projection and client convergence

- Resource snapshots are monotonic by version.
- Duplicate projection delivery is harmless.
- A failed run cannot leave the client at `running` while HTTP returns `failed`.
- Moving a Todo invalidates the old and new collections.
- Reconnect reconstructs current durable Parts and the latest progress state.

### Scheduling

- A scheduled invocation cannot exist without the corresponding domain transition, or vice versa.
- Duplicate runner delivery executes domain work once.
- Worker death before commit permits a safe retry.
- Worker death after commit resumes finalization only.
- Cancellation before execution prevents the run.
- Cancellation after an irreversible commit reports the committed outcome honestly.

### Resource bounds

- Progress updates do not grow Thread history without bound.
- Slow subscribers cannot cause unbounded server memory.
- Completed invocation and Thread state has a defined retention policy.
- A load test with concurrent Todo runs stays within latency and memory budgets.

## 18. What the final Todo plugin should teach

The reference plugin's comments should teach:

```text
why Todos have these states
why nesting is limited to one level
why starting, finishing, and failing are distinct transitions
how inference output maps to typed work Parts
how running a parent relates to its steps
```

It should not teach:

```text
why a nested invocation creates a commit boundary
which writes survive rollback
how projection timing works
where Thread IDs must be propagated
how a queue deduplicates work
which live events are transient internally
```

The reference plugin is successful when a developer reads it and thinks about Todos, not distributed transactions.

## 19. Decision summary

Adopt these design decisions provisionally:

1. Keep `start`, `finish`, and `fail` as explicit domain Actions.
2. Treat a declared child Action invocation as a separately identified durable domain transition.
3. Make nested invocation typed and causally inherited by default.
4. Remove permanent Thread ownership from the Todo Resource.
5. Run child steps in the current Thread unless the product explicitly requests separate work.
6. Keep provider streaming logic in the plugin; keep transport and persistence mechanics in Praxem.
7. Replace binary transient Parts with semantic retention where the use case requires latest-state recovery.
8. Keep scheduling as a semantic “run this Action later” operation, but require atomic durable invocation creation.
9. Derive Resource projection and collection invalidation from Praxem-aware committed mutations.
10. Do not rewrite the demo until the runtime can make the simpler version true.

## North-star example

The essential execution code should remain understandable without a distributed-systems explanation:

```ts
async execute(input, ctx) {
  const { todo } = await ctx.invoke(actions.start, input);

  try {
    const summary = await performTodoWork(todo, ctx);
    const completed = await ctx.invoke(actions.finish, {
      todo: input.todo,
      summary,
    });

    await ctx.thread.write(
      todoParts.result({ todoId: todo.id, summary }),
    );

    return { todo: completed.todo, summary };
  } catch (error) {
    const message = publicErrorMessage(error);

    await ctx.invoke(actions.fail, {
      todo: input.todo,
      message,
    });

    await ctx.thread.write(
      todoParts.failure({ todoId: todo.id, message }),
    );

    throw error;
  }
}
```

The plugin states what happened. Praxem makes it durable, authorized, idempotent, observable, recoverable, and live.

That is the compression boundary working.
