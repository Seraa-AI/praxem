# Praxem architecture correction guide

Status: architectural direction, not a frozen specification.

## Purpose

This document is an architectural correction guide for Praxem. It exists to bring the implementation back in line with the original thesis:

> The developer works primarily on domain logic. Praxem owns the load-bearing runtime concerns.

The goal is not to add more runtime primitives to the plugin API. The goal is to remove places where plugin authors must understand Praxem's internal coordination machinery to write correct domain code.

The framework succeeds when an application developer can describe the domain and the work that can be done, while Praxem handles execution, identity, coordination, durability, projection, live updates, and AI participation.

## 1. Canonical mental model

The clearest model of the library is:

```text
Resources — what the system knows
Actions   — what can be done
Threads   — where work gets done
Parts     — how work becomes observable and interactive
```

These four concepts should remain the primary vocabulary exposed to developers.

### Resources

Resources represent durable domain knowledge and state.

Examples include documents, matters, todos, clients, contracts, invoices, calendar events, folders, and tasks. A resource exists because the domain needs it. It does not need a thread in order to exist, and it remains a domain object whether or not AI ever touches it.

A useful question for identifying a resource is:

> What does the system know?

### Actions

Actions represent capabilities or domain transitions.

Examples include:

- creating or completing a Todo;
- renaming a document;
- approving an invoice;
- matching a calendar event;
- reviewing a contract;
- archiving a matter.

A useful question for identifying an action is:

> What can be done?

Actions should be usable regardless of the actor. The same action may be invoked by a human UI, agent, API, automation, or the system itself. The domain architecture should not change when the actor changes.

That is the practical meaning of AI-native:

> AI-native means the architecture does not change when AI becomes an actor.

An action is therefore not an AI tool. It is a domain capability. Praxem may expose that capability to an agent as a tool, but the action remains the source of truth.

### Threads

Threads are where work gets done.

A thread is not:

- another representation of a resource;
- a generic audit log;
- automatically created for every domain object.

A thread exists when work needs an execution context. Examples include reviewing a document, researching a legal question, drafting an amendment, extracting obligations, executing a multi-step task, asking for approval, resolving ambiguity, or running AI-assisted work on behalf of a resource.

A useful question for identifying a thread is:

> What work is being done?

A resource may have zero, one, or many threads associated with work performed on its behalf:

```text
Document:123
    │
    ├── Review thread
    ├── Draft amendment thread
    └── Extract obligations thread
```

The document remains the resource. The threads are independent executions of work operating on or for that resource.

The core invariant is:

> Resources hold domain state. Threads exist when work needs an execution context.

Or more compactly:

> Resources are what the system knows. Threads are where the system works.

### Parts

Parts are how work inside a thread becomes typed, observable, and interactive for the client. They exist because a thread contains more than text.

Examples include text, tool calls, tool results, approval requests, questions, files, review findings, document diffs, extraction tables, plans, progress, launch information, structured results, and error states.

A useful question for identifying a part is:

> What does this work currently look like to the client?

Parts allow the client to understand plugin-produced work without understanding the plugin implementation:

```text
Thread
  │
  ├── text part
  ├── tool-call part
  ├── approval part
  ├── result part
  └── plugin-specific typed part
              │
              ▼
           renderer
              │
              ▼
              UI
```

Parts belong to the work experience, not the domain model. A Todo or Document is not a Part. A `TodoListPart` may exist when a thread needs to display Todo information during work.

## 2. The three architectural layers

```text
┌──────────────────────────────────────┐
│                DOMAIN                │
│                                      │
│ resources · actions · domain types   │
│ domain state                         │
└─────────────────┬────────────────────┘
                  │ work performed on
                  ▼
┌──────────────────────────────────────┐
│                 WORK                 │
│                                      │
│ threads · invocations · pauses       │
│ approvals · questions                │
└─────────────────┬────────────────────┘
                  │ represented through
                  ▼
┌──────────────────────────────────────┐
│              EXPERIENCE              │
│                                      │
│ parts · renderers · live updates     │
│ interaction                          │
└──────────────────────────────────────┘
```

The developer should spend most of their time in the Domain layer and in the typed Experience required by their plugin.

Praxem should own most of the Work execution machinery:

- identity, actor, organization, tenant, authorization, and causal context;
- transaction handling, commit ordering, idempotency, retries, and recovery;
- cancellation, pause, resume, and hosted execution;
- projections, subscriptions, resource invalidation, and live updates;
- thread and Part persistence;
- tool and agent execution;
- tracing and consistency between durable and live state.

The existence of these systems is not a problem. Forcing plugin developers to reason about them is.

The value proposition is not that these problems no longer exist. It is that Praxem already solves them, so the application developer does not have to.

## 3. What the plugin developer owns

The plugin author should primarily make domain decisions:

- a Todo can be completed;
- a document can be reviewed;
- an invoice can be approved;
- a matter can be archived;
- this work requires approval;
- this workflow needs more information from the user;
- this result should appear as a review-finding Part.

The following are normally runtime concerns and should not appear in plugin code:

- use a separate transaction here;
- propagate `threadId` to this invocation;
- publish this topic after commit;
- invalidate this resource manually;
- use projection mode X;
- use `REQUIRES_NEW`;
- persist this Part outside the current transaction;
- retry this effect with these runtime semantics.

The correction rule is:

> If the developer is making a domain decision, keep it explicit. If they are making a coordination decision required to preserve that domain decision, Praxem should absorb it.

## 4. Where the current build drifted

The reference Todo plugin exposed several pieces of runtime reasoning to the plugin author:

- knowing why `todos.start` needs to be a separate committed transition;
- knowing why `todos.fail` needs a nested invocation to survive rollback;
- knowing why a failure-related Part belongs to the thread while a status write does not;
- manually passing `{ threadId }` to `ctx.invoke`;
- reasoning directly about projection timing;
- reasoning directly about transaction rollback behavior.

These are signs that the compression boundary leaked.

The wrong response is to add public APIs such as:

```ts
ctx.afterCommit(...)
ctx.afterRollback(...)
ctx.newTransaction(...)
ctx.publish(...)
ctx.invalidate(...)
ctx.projection(...)
ctx.propagateThread(...)
```

That would expose the runtime more cleanly, but it would still expose the runtime. It would move Praxem toward being a coordination toolkit rather than a framework that owns coordination.

The intended correction is to ask:

> Why did the plugin author need to understand this runtime mechanism at all?

## 5. Domain semantics versus runtime mechanics

This distinction should guide refactoring.

### Domain semantics: keep explicit

```text
This Todo has started.
This Todo failed.
Approve this invoice.
Review this document.
Ask the user which matter they mean.
Show these findings to the client.
This is a separate piece of work.
```

### Runtime mechanics: absorb

```text
This update must use its own transaction.
This child invocation must inherit threadId.
This write must publish after commit.
This resource topic must be invalidated.
This thread Part must persist outside the parent rollback.
This operation requires a nested invocation.
This projection must reconnect using cursor X.
```

The plugin should communicate meaning. Praxem should provide the mechanics needed to preserve that meaning.

## 6. Actions must mean more than functions

An action is not merely a function registered with Praxem. It is a declared domain capability or transition executed under Praxem's guarantees.

Calling a normal TypeScript function such as `completeTodo()` is implementation logic. Calling:

```ts
await ctx.invoke(actions.completeTodo, input)
```

means:

> Execute the declared `completeTodo` domain action as part of Praxem's execution model.

The developer should not need to know how that action becomes durable, observable, authorized, projected, or attached to the current work context.

## 7. `invoke` should preserve context structurally

Manual propagation is a runtime leak:

```ts
await ctx.invoke(action, input, {
  threadId: ctx.threadId,
})
```

If one action invokes another during work, Praxem already knows the relevant execution context. The child invocation should automatically inherit the appropriate context, including actor, principal, organization, thread, root invocation, parent invocation, permissions, and trace.

The developer-facing rule should be:

> An invoked action continues the current causal work context unless the architecture explicitly defines a new root of work.

The plugin author should not manually maintain Praxem's runtime invariants.

## 8. Separate domain transitions remain domain logic

Removing runtime knowledge does not mean collapsing every workflow into one giant action.

For example, these may genuinely be separate domain transitions:

```text
Todo: PENDING → RUNNING
Todo: RUNNING → COMPLETED
Todo: RUNNING → FAILED
```

The plugin author may therefore write:

```ts
await ctx.invoke(actions.startTodo, input)

try {
  const result = await performWork()

  return ctx.invoke(actions.completeTodo, {
    ...input,
    result,
  })
} catch (error) {
  await ctx.invoke(actions.failTodo, {
    ...input,
    error,
  })

  throw error
}
```

This can be correct because the developer is expressing the domain: work started, then completed or failed.

What should disappear is the reasoning that `startTodo` must be invoked separately because otherwise its write rolls back with the parent transaction. Praxem should make the domain explanation sufficient.

## 9. Resources and Threads must not collapse

A recurring danger is treating every interactive resource as a thread.

Consider blog comments. Comments are domain data with identity, authorship, permissions, editing, deletion, moderation state, and pagination:

```text
BlogPost
  └── Comments[]
```

They are resources or domain records, not threads merely because people communicate through them.

If a user asks, “Moderate these comments and identify abusive ones,” work now exists:

```text
BlogPost / Comments
        │
        ▼
      Thread
```

The thread contains the moderation work.

The durable rule is:

> A domain object does not become a thread simply because humans or AI interact with it. Threads model work; Resources model the domain.

## 10. Not every Resource needs work

```text
Resource
   │
   ├── no work
   ├── one thread
   └── many threads
```

A client record, document, or Todo may simply exist. A Todo may be completed through a normal UI without requiring a thread. Threads appear only when a work lifecycle needs them.

This keeps Praxem useful for ordinary application behavior and AI-assisted work without creating separate architectures.

## 11. Human and AI invocation share one domain path

```text
Button ──────┐
Agent ───────┤
API ─────────┤
Automation ──┼──► Action ───► Domain
System ──────┘
```

There should not be separate human and AI implementations:

```text
Human: UI → service → domain
AI:    agent → separate tool handler → duplicated domain logic
```

Those paths will drift. The action is the domain capability; the runtime determines how different actors reach it safely.

## 12. Derive tools from capabilities

When an action is agent-callable, Praxem should derive as much as possible from its definition:

- name and description;
- input schema and validation;
- authorization and invocation path;
- result typing.

The plugin author should not maintain separate copies of the same capability as a domain action, AI tool handler, API handler, and UI mutation.

One capability should serve multiple actors.

## 13. Parts are the client contract for work

Parts let a client render and interact with structured work. Examples include `review-finding`, `approval-request`, `ask-user`, `document-diff`, `todo-list`, `calendar-match`, `file`, `plan`, and `progress`.

```text
Plugin work
    │
    ▼
typed Part
    │
    ▼
host renderer
    │
    ▼
user experience
```

This is especially important for external plugins. The host application should not need plugin-specific runtime knowledge to display plugin work. It needs the typed Part contract.

## 14. Projection remains a runtime responsibility

The plugin should not normally call:

```ts
ctx.invalidate(...)
ctx.publish(...)
ctx.project(...)
```

The plugin describes domain changes. Praxem determines how those changes become visible:

```text
domain state changes
        │
        ▼
durable truth
        │
        ▼
Praxem projection machinery
        │
        ▼
live observers
```

The developer should think, “I changed the Resource.” Praxem should think, “Which observations are affected, and how do I move them from durable truth to live state correctly?”

The durable/live handoff is one of the load-bearing problems Praxem exists to solve. Do not push it back into plugin code.

## 15. The durable/live boundary

The architecture contains an important symmetry:

| Concept   | Durable side       | Live side          |
| --------- | ------------------ | ------------------ |
| Actions   | store mutations    | projection         |
| Threads   | persisted work     | topic/subscription |
| Resources | durable read model | observation        |

The difficult systems question is:

> How does Praxem move from durable truth to live observation without gaps, duplication, stale state, or contradictory projections?

The runtime may need sophisticated cursor, event ordering, commit ordering, subscription, reconnect, invalidation, replay, and deduplication mechanisms. Those are implementation details of the guarantee, not plugin-author concerns.

## 16. The Todo plugin as compression test

The Todo plugin should be the canonical test of whether Praxem preserves its thesis. A developer should be able to understand it primarily in domain terms:

```ts
const Todo = resource({
  schema: TodoSchema,
})

const createTodo = action({
  input: CreateTodoSchema,

  async run(ctx, input) {
    return Todo.create({
      title: input.title,
      status: 'pending',
    })
  },
})

const completeTodo = action({
  input: CompleteTodoSchema,

  async run(ctx, { id }) {
    return Todo.update(id, {
      status: 'completed',
    })
  },
})
```

A normal UI can call `completeTodo`; no thread is required.

When a user asks an agent to organize their Todos and complete the ones it already handled, work exists:

```text
Thread
  │
  ├── user request
  ├── AI reads Todos
  ├── AI plans
  ├── AI invokes completeTodo
  └── AI explains the result
```

The Todo domain model and action did not change. AI simply became another actor. That is the thesis working correctly.

## 17. Reference plugin review checklist

For every line in the reference Todo plugin, apply four tests.

### Domain test

Is the line expressing something the Todo domain actually cares about?

Keep domain statements such as:

- the Todo becomes running, completed, or failed;
- user approval is required;
- Todo results need a structured representation.

### Runtime leak test

Is the line present only because of Praxem's implementation?

Treat these as smells:

- `threadId` propagation;
- transaction or projection modes;
- manual invalidation or publishing;
- rollback-survival plumbing;
- retry and cursor mechanics.

### Derivation test

Does Praxem already possess enough structural information to determine this automatically? If yes, absorb it into the runtime.

### New-concept test

Are we adding a public primitive only to expose runtime machinery more cleanly? If yes, stop and strengthen existing guarantees before adding vocabulary.

## 18. Refactoring priorities

### 1. Remove manual work-context propagation

Search for plugin code manually passing thread, actor, principal, organization, or invocation identifiers when the runtime already has that context. Make inheritance structural.

### 2. Remove transaction knowledge from plugin code

Find places where correctness depends on knowing the current transaction, nested transactions, rollback behavior, or commit boundaries. Recover the underlying domain intent, then make the runtime preserve it automatically.

Do not solve this by exposing more transaction APIs unless transaction behavior is genuinely part of the domain contract.

### 3. Remove projection plumbing

Move publishing, invalidation, projection modes, topic construction, and manual live-state repair behind Resource, Thread, and Action guarantees wherever possible.

### 4. Re-evaluate thread creation

For Resources that automatically become Threads, ask whether they represent durable domain state or an actual unit of work. Keep domain state as a Resource; use a Thread only while work is being performed.

### 5. Re-evaluate Parts

For each Part, ask whether it represents work to the client or has become a second domain model. Durable domain knowledge probably belongs in a Resource. A typed representation of work belongs in a Part.

### 6. Collapse duplicate actor paths

Find UI handlers, agent tools, API mutations, and automation callbacks implementing the same capability. Converge them on one Action.

### 7. Make the Todo plugin intentionally boring

The Todo plugin should not impress people by exposing Praxem internals. It should demonstrate that correct AI-enabled behavior requires remarkably little domain code.

## 19. APIs that deserve suspicion

Any proposed public API in these categories deserves extra scrutiny:

```ts
ctx.afterCommit(...)
ctx.afterRollback(...)
ctx.transaction(...)
ctx.newTransaction(...)
ctx.publish(...)
ctx.invalidate(...)
ctx.project(...)
ctx.propagate(...)
ctx.retry(...)
ctx.outbox(...)
```

These mechanisms may exist internally. Before exposing one, answer:

1. What domain decision is the plugin author trying to express?
2. Why can existing Praxem concepts not carry that meaning?
3. Does the runtime already have enough context to infer the correct behavior?
4. Would exposing it require every plugin author to learn another systems concept?
5. Is it a semantic concept or merely runtime topology?

If the answer is “runtime topology,” keep it internal.

## 20. The compression boundary

```text
                 PLUGIN AUTHOR

                  Resource
                     │
                   Action
                     │
                   Thread
                     │
                    Part

──────────────────────────────────────
            COMPRESSION BOUNDARY
──────────────────────────────────────

                    PRAXEM

       invocation lifecycle · identity
       transactions · commit · projection
       subscriptions · retries · recovery
       idempotency · cancellation · tracing
       pause/resume · consistency
```

The bottom half may grow significantly. The top half should resist growth—not because runtime concepts are unimportant, but because they are precisely the load-bearing concepts Praxem exists to absorb.

## 21. Architectural north star

The architecture should be judged against this statement:

> Praxem lets developers describe domain knowledge, domain capabilities, and the typed experience of AI work. The runtime owns the coordination required to execute that work correctly.

In its shortest form:

> Resources are what the system knows. Actions are what can be done. Threads are where work gets done. Parts are how that work becomes observable and interactive.

Everything else should justify why it needs to cross that boundary.

## 22. Definition of done

The correction is successful when a developer can build the Todo reference plugin by answering only these questions:

| Concept  | Developer question                                                                     |
| -------- | -------------------------------------------------------------------------------------- |
| Resource | What domain state exists?                                                              |
| Action   | What can users, agents, APIs, or systems do to it?                                     |
| Thread   | What work requires an execution context?                                               |
| Part     | What structured representation lets the client understand and interact with that work? |

They should not need to correctly answer:

- Which transaction owns this write?
- Will this child roll back with the parent?
- Which topic should be published?
- Should this Resource be invalidated?
- How is Thread identity propagated?
- When is a Part committed?
- How does reconnect avoid gaps?
- How does an agent invocation inherit identity?
- How are retries deduplicated?

Those questions still require excellent answers, but the answers belong inside Praxem.

That is the architecture.
