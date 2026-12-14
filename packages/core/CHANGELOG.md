# @praxem/core

## 0.8.0

### Patch Changes

- @praxem/protocol@0.8.0

## 0.7.0

### Patch Changes

- @praxem/protocol@0.7.0

## 0.6.1

### Patch Changes

- @praxem/protocol@0.6.1

## 0.6.0

### Minor Changes

- 4a40e2c: Plugins can use the host's services, such as PostHog or S3, through `requires` and `ctx.services`, and an app can give one plugin its own with `bind`.

  - `requires: { analytics: service<Analytics>() }` on `definePlugin` names each service a plugin uses by the interface it needs, not the vendor client that provides it.
  - `ctx.services.analytics` holds that service, already opened. It's there in actions built through the plugin's `actions` factory, its resources' `list` and `resolve`, and its middleware, however the action runs: called, scheduled or on an event. It holds only what the plugin declared, and is absent when the plugin requires nothing.
  - `defineApp` needs a service under each required key whose value fits the interface. A missing or mismatched service is a compile error. For a plugin the compiler can't see, such as one typed `AnyPlugin`, a missing service is refused when `defineApp` runs.
  - `defineApp({ bind: { billing: { files: receipts } } })` gives one plugin its own service in place of the app's, by plugin id and required key. A bound service must fit the plugin's interface. When every plugin requiring a key is bound, the app needs no default for it. Binding a plugin that isn't installed, or a key it doesn't require, is a compile error, and is refused again when `defineApp` runs. Bound services open and close with the app's, once per instance.
  - A store's `(services) => …` parameter is still checked as before, and `bind` doesn't reach it. A plugin can use both.
  - New exports: `service`, `ServiceRequirement`, `RequirementRecord`, `ServiceValues`, `PluginFacilities`, `ServiceBindings`.

  Breaking:

  - `Plugin` has a required `requires`, and `App` a required `bind`, so code that builds either by hand needs one (`{}` will do).
  - `Plugin` has a tenth type parameter, `Needs`, and `AnyPlugin` passes `any` for it. Code that matches `Plugin<…>` by position may need updating, and a value typed as plain `Plugin` no longer accepts a plugin that uses `requires`: type it `AnyPlugin` to accept any plugin.

- 9158709: `praxem.runners` gives the app's runners to the host, each with its own type: `praxem.runners.background.queue('email')` on a BullMQ runner, for a test harness or a health check, with no reference kept on the side.

  `defineApp` keeps each runner's type, and `App` has a third type parameter, `Runners`, defaulting to `Record<string, Runner>`.

  Breaking: an app's `runners` is now typed exactly, so indexing it with an arbitrary string (`app.runners[name]`) no longer compiles. Name the runner, or widen with a `Record<string, Runner>` annotation where the name is dynamic.

  Also breaking, for the same reason: a bare `Praxem` (typed as any app's) can no longer be passed where a `Praxem<typeof app>` of an app with named runners is expected. Keep the app's own type where the runtime is created and passed around; `@praxem/vite` now does (below).

### Patch Changes

- eabe728: An action run as a job knows which attempt it is: `ctx.execution.attempt`, from 1. BullMQ passes `attemptsMade + 1`; a wait for a known while, or a redelivery after a stall, keeps the number. The inline runner, which doesn't retry, always passes 1. It's absent for work that isn't a job.

  A runner hands it over as the third argument of the `run` it's given in `consume`, `run(job, jobId, { attempt })`. `runJobOptions(jobId, delivery)` turns that into what `runtime.runJob` takes, leaving the attempt out when the runner gave none. A worker of your own calls `runtime.runJob(job, runJobOptions(jobId, delivery))`. New exports: `runJobOptions`, and the types `RunJob` and `Delivery`.

- de11a99: A guard sees what a discovery read targets: `resource` for a `list`, a `resolve`, or a watch of a record or list, and `collection`, by name, for a watch of a list. Both are absent for an action. A rule can then be declared per resource, as an extension a guard reads, rather than per plugin, so a plugin can open one resource to a kind of caller and keep another closed. `projectExtensions` asks the same guards with the same `resource`, so a caller is shown only the resources it may read; `can` and `manifest`, which ask about actions, see neither. A list claimed by several resources is asked of each, with its own. New exported type: `CollectionRef`.
- c15996d: `runtime.scheduled(key, { runner? })` says where a keyed job stands: `'queued'`, `'running'`, or `undefined` once it finished, failed for good, was taken back, or never existed. A job committed to a transactional outbox but not yet dispatched already reads as `'queued'`, and one with a cancel waiting there as gone, unless it is already running: a cancel never takes back a running job. It's a reading, not a lock.

  A runner reports with a new optional `state(key)`, also on `defineRunner`. The BullMQ runner has one: a repeating rule that stands is `'queued'`, an active job `'running'`. The inline runner has one too. `scheduled` names a runner without one rather than guessing. New exported types: `ScheduledState`, `ScheduledOptions`.

- 9ab2158: An action can run without a transaction, for work that waits on a model, a provider or a person: `action({ transaction: false })`.

  - Its body holds no transaction. Each `ctx.invoke` it makes commits on its own and is delivered when it does, so a long run shows its progress while it waits. A failed step can be caught and the action carries on. One that isn't caught fails the action, and the steps that committed stay committed.
  - Each `ctx.store` write commits alone, together with its projection.
  - `ctx.schedule`, `ctx.unschedule` and `ctx.event.emit` are persisted at the call, through the outbox where there is one, before the action's outcome, failed or not, and kept whatever the action does next. One that can't be persisted fails the action. Each attempt is its own intent: give a schedule its own `key` if a retry must not queue it twice. An emit takes none, so a retried action emits again. `ctx.tx` is `undefined`.
  - Its result's `changes`, and its error's `invalidate`, name everything its steps and writes committed, once each, a failed step's included, so a client without a socket stays current.
  - Guards, validation, the principal, the request key and tracing are unchanged.
  - Called with `ctx.invoke` from an action that has a transaction, it is refused, before any thread turn opens for it: schedule it, or set `transaction: false` on the caller too.
  - `ctx.invoke(action, input, { requestKey })` names a step's work, from a `transaction: false` action. A retried action runs its body again, and a step whose key already committed returns its stored outcome instead of running twice. The same key with different input is refused. It needs the idempotency store `createPraxem` has by default. A `requestKey` on a call that joins its caller's transaction is refused.

  `InvokeFromActionOptions` is now exported.

  Nothing replays or resumes a retried action, and keys don't make a provider's side effect happen once: pass the step's key to the provider's own idempotency API where it has one.
  - @praxem/protocol@0.6.0

## 0.5.0

### Minor Changes

- 4129819: Plugins can say something happened, and other plugins can react: `ctx.event.emit` and `subscribe`.

  - `defineEvent({ payload })` declares an event, listed on a plugin's `events` and named `${pluginId}.${key}`. An event without a payload is only its name.
  - `ctx.event.emit(event, payload)` checks the payload against the event's schema, then schedules every subscribed action with it. Each reaction is a job, so it waits for the action to commit (recorded with its writes on a transactional outbox, even when the emit is not awaited), runs as the principal and surface that emitted it, and is keyed `<request>:event:<n>:<action>`, so a retried request with a request key emits the same jobs.
  - `subscribe(event, action, options?)`, listed on a plugin's `on`, takes an Action or an `actionRef` contract. The payload must satisfy the action's input, checked at compile time. The options are `schedule`'s, a runner and its own options included, less `key`, `replace` and `threadId`.
  - `runtime.emit(event, payload, { principal, key? })` emits from outside an action, such as a webhook. There is no transaction to wait for, so the reactions are queued at once, after every one of them has accepted the payload. With a `key`, each is queued under `${key}:event:${eventName}:${actionId}`, so a redelivered webhook is queued once. Reactions run on the `ui` surface, as `runtime.schedule`'s jobs do.
  - `defineApp` refuses a subscription to an event whose plugin is not installed, to an action the app does not register (or another instance of it, or a contract declared again rather than imported), or of one action to one event twice. The runtime refuses to start when a subscription's runner cannot be found, by the rule every schedule meets. `emit` refuses an event that is not the app's.

  Breaking:

  - `RuntimeEnv` and `BaseContext` have a required `event`, so code that builds either by hand, such as a test fake, needs one.
  - `App` and `Plugin` each have required `events` and `subscriptions`, and `PluginShape` (what `threads` and `on` receive) has required `events`, so code that builds any of them by hand needs them.

### Patch Changes

- 0c7286f: For runner drivers:

  - `isJob(value)` checks a job read back from a queue: what a queue stores comes back as `unknown`, and anyone with access can add to it. It checks every field a job carries (action, principal, surface, thread, trace, plugin version, arming), and it is now also what core applies to jobs in its outbox, so a stored job with a malformed surface or thread is skipped, as an unreadable record already is, rather than run.
  - A job a transactional outbox recorded, which its runner refuses as terminal (`RuntimeError` with `retryable: false`, options it can never take for instance), is dropped and logged as `schedule.refused`. Before, it was offered again on every pass and held back every job and cancel recorded after it under the same key.
  - @praxem/protocol@0.5.0

## 0.4.0

### Minor Changes

- e529b47: A scheduled job can be taken back, or replaced.

  - `ctx.unschedule(key)` and `runtime.unschedule(key)` take back the job queued under `key` before it runs: a delayed job is removed, a repeating one stops.
  - `schedule(action, input, { key, replace: true })` takes back what is queued under `key` and queues the new job, as one step. The job carries an `arming`, which `runJob` adds to the request key, so a replacement runs even when its key already ran, while a redelivery of it still replays. A plain schedule is unchanged: one key, one intent, run once.
  - Inside an action both wait for the commit, so an action that rolls back changes nothing, and reach the runner in the order the action called them. With a transactional outbox they are recorded with the action's writes, as `cancel` records and one `job` record per replacement, and a failed cancel holds back what follows it under the same key. Without one, a replacement whose cancel failed is dropped and logged as `schedule.dropped`.
  - A runner takes work back with an optional `cancel(key)`. `defineRunner` passes it through, and `inlineRunner` implements it. `unschedule` and `replace` refuse when the runner has none.
  - Nested calls name their scheduling by the outermost request, so a retried request records the same jobs.

  Breaking:

  - `OutboxRecord` has a new `kind: 'cancel'` member (`CancelRecord`), so an exhaustive `switch` over it needs a case.
  - `RuntimeEnv` and `BaseContext` have a required `unschedule`, so code that builds either by hand, such as a test fake, needs one.
  - `inlineRunner` treats an enqueue of a key it already holds as the same job, as BullMQ does. Before, a second enqueue under a held key set a second timer, and both ran.
  - A job a nested call schedules without a `key` gets a different default key than before, derived from the outermost request.
  - In a deploy that mixes versions, an older process skips a `cancel` record it cannot read and delivers what follows it, and claims a replacement under its key alone, so a replacement whose key already ran replays there. Deploy the new version to every process before relying on `unschedule` or `replace`.

- e723b24: Jobs and cancels in a transactional outbox reach their runners from one process at a time. Every process drains the outbox, and two delivering the same records could hand a cancel over late, after the job armed behind it, and take that job back.

  - The `Outbox` port has optional `lease(holder, ttlMs)` and `release(holder)`. The projection worker hands jobs and cancels over only while it holds the lease, renewing it once a third has passed, and gives it up when it stops. Projections still go from every process, at once: a process without the lease reads them with `pending(limit, { projectionsOnly: true })`, past the jobs it may not hand over.
  - `prismaOutbox` keeps the lease in a `PraxemOutboxLease` row. An outbox without a lease delivers everything, as before; one that is not transactional (memory, Redis) never carries jobs, so it needs none.
  - A job another process recorded waits for the holder's next pass: its next commit, or the outbox poll (`projectionRetryMs`, 1 s by default). After a crash, the next process takes over once the crashed one's lease lapses (30 s).

  Breaking:

  - `prismaOutbox` needs the `PraxemOutboxLease` model (in `PRAXEM_OUTBOX_MODEL`). Add it and migrate before upgrading.
  - `PrismaOutboxClient` has a required `praxemOutboxLease` delegate.
  - `Outbox.pending` takes an optional second argument. An outbox of your own that ignores it still works, but its projections can wait behind a batch of jobs for the lease holder.

### Patch Changes

- @praxem/protocol@0.4.0

## 0.3.1

### Patch Changes

- @praxem/protocol@0.3.1

## 0.3.0

### Minor Changes

- c525588: A read computed from many records, such as a total, can now update live. Declare what it depends on with `dependsOn`: a resource type, meaning any record of it in the caller's organization, or a collection, as a list or a function of the input. `useRead(action, input)` in React, or `client.read` outside it, shows the result and reads it again when any of those change, in this tab or another. Changes that arrive while a read is in flight cause one more read, not one each.

  Every write now also publishes one `type.changed` frame per resource type it touched, to that type's topic in the writer's organization. It carries no record. Watching it is allowed to whoever may list the type in that organization. `runtime.announce` takes an `orgId` on a resource to do the same for a change made outside an action. A live read sends `praxem-read-only: 1`, and the runtime refuses anything but a read for it (`InvokeOptions.readOnly`), so a mutation passed to `useRead` never runs. A custom `HttpTransport` forwards the new `readOnly` call option as that header, and an API served cross-origin with an explicit `Access-Control-Allow-Headers` list must allow it.

  Breaking:

  - A custom `TopicScheme` needs `type(orgId, type)` and `typeOf(topic)`. The default scheme uses `changes/<type>/<orgId>`; an app topic of that shape whose type isn't a declared resource still reaches the app's own definition.
  - A `dependsOn` list naming neither a resource type nor an owned collection, or set on an action that isn't a read, is refused when the runtime is created. A name returned by a `dependsOn` function is checked when the read runs.
  - `ServerFrame` has a new `type.changed` member, so an exhaustive `switch` over it needs a case.

- 72a11b9: Actions in a plugin declared in its own `const`, such as a plugin in its own file, are typed like any other. An action there with no input schema had its input typed `any`, so calling it with nothing failed to compile; one with no output schema had its output typed `any`, so mistakes with the result compiled; and in the object form (`actions: { … }`) its `ctx` accepted facilities it never declared. Now no input means it can be called with nothing, the output is what `execute` returns, and `ctx` holds what the action composed. Code that relied on that `any` may now report type errors it was hiding.

  Praxem's types now need TypeScript 5.4 or later, declared as an optional peer dependency of `@praxem/core`.

- f590535: `praxem.route(handler, { maxBodyBytes })` holds a route you write, such as an upload, to the rules Praxem's own routes follow. A request from another site (anything but a GET or HEAD) is refused, the principal is resolved before the handler runs, the body is cut off past `maxBodyBytes` (counted as it's read, so a chunked upload can't get around it), and the handler gets a `caller` acting as the request's principal. Whatever the handler throws reaches `onError` and is answered the way Praxem's routes answer it.

  `errorResponse(error, log)` builds that answer for a host serving routes without `createPraxem`: the status for the error's code, the same `{ error }` body, and `Retry-After` when the refusal says how long to wait. An error that isn't a `RuntimeError` is logged and answered with a generic 500.

  Praxem's handler now builds every error through it, so a cross-origin refusal and an unknown route also say `retryable: false`, as a thrown `forbidden` or `not_found` already did. A `maxBodyBytes` that isn't zero or more, such as `NaN` from an unset variable, is now refused when the runtime is created instead of turning the limit off.

- ea79db7: Nested `ctx.invoke` calls may go 32 deep; one deeper is refused instead of recursing until the process runs out of memory. A chain of actions that legitimately goes deeper than 32 now fails: raise the limit with `createPraxem({ maxInvokeDepth })` (or `createRuntime`), where `0` refuses every nested call. `DEFAULT_MAX_INVOKE_DEPTH` is the default.

  The caller gets an `internal` error marked not retryable, so a queue doesn't spend its retries on a loop. The chain, which can name server-only actions, goes to the server log as `invoke.depth-exceeded` rather than to the client. An action sees what led to it in `ctx.trace.callers`.

- 3ed6c8e: Server-only actions are left out of a client's types. An action declared `exposure: 'server'` keeps that in its type, so `client.actions`, `client.can`, the hooks from `createPraxemHooks` (`useAction`, `useCan`, `useCollection`) and the standalone `useAction` no longer offer it. The standalone `useCan` and `useCollection` take any string, as before.

  Code that named a server-only action through a client stops compiling. A call already failed with `not_found`, and `can`/`useCan` already answered `false`, so remove them; a test that checks the server refuses one keeps the call under `@ts-expect-error`. An action whose type arguments are written out isn't certainly server-only by type, so a client keeps it and the server still refuses it.

  `createCaller` and `ctx.invoke` still see every action. `ClientActionsOf<App>` is the filter, exported for code that types its own client.

### Patch Changes

- cdbce09: A store can have methods beyond get, list, create, update and delete. Any other method on the store is a read and reaches an action typed; until now it type-checked but was missing at runtime, and a full store's extra methods were also missing from its type. Its methods and getters run on the object passed to `resourceStore` and are looked up when used, so a class keeps its private fields, outside an action too, and a method replaced later, such as a test's `vi.spyOn(table, 'get')`, is the one called. Writes of the store's own go in the new `writes` option of `resourceStore`. The records each one hands back are published as changed; one whose result isn't those records names them with `store.changed(...)` or `store.removed(...)`. `WritingStore`, `StoreWrite` and `WriteResult` are exported for writes kept in helpers, and `OwnWrites` for `BoundStore.writes`.
- Updated dependencies [c525588]
  - @praxem/protocol@0.3.0

## 0.2.0

### Minor Changes

- cd04d82: Action contracts: `actionRef(id, { input, output, effect, describe })` declares an action without implementing it. The owning plugin implements it with `action({ ref, execute })`, which takes every schema from the contract. Any plugin calls it with `ctx.invoke(ref, input)` or `ctx.schedule(ref, input)`, typed by the same schemas. Plugins that call each other no longer degrade to `any`, and nested results need no `z.parse`. `execute` must return what the output schema accepts. An implementation can't restate the contract's schemas, must be registered under the contract's id, and a second contract declared with the same id is refused at runtime. Calls through a contract go through the usual guards, validation and transaction.
- 78457a3: An action whose contract takes no input is called the way an inline action without input always was: with nothing, `undefined` or `{}`, through `ctx.invoke`, `ctx.schedule`, a caller or the client. Before, its input was exactly `void`, so `run({})` stopped compiling the moment an action moved to a contract. An object with properties is still refused. Exported as `NoInput`.
- 7eeda89: Actions can reach the invocation's transaction as `ctx.tx`: the handle the app's `TransactionRunner` produced, the same one its store factories receive, shared by nested `ctx.invoke` calls. Use it for work a resource store doesn't fit, such as batched inserts or reads across tables, instead of disguising it as a store's `create`. Writes made through it aren't tracked, so nothing is published for them. It's `undefined` with no runner.
- 5886f4b: HTTP request bodies over `maxBodyBytes`, 1 MiB by default, are refused with 413 and the new `too_large` error code before they are buffered. Bodies used to be read whole with no ceiling, so one request could hold as much memory as it sent. The default matches the socket frame limit. Raise it with `createPraxem({ maxBodyBytes })`.
- b2b39a2: Actions, reads and socket upgrades from another site are refused. Browsers send cookies with cross-site handshakes and POSTs, so with cookie auth another site's page could otherwise open a socket or run an action as the signed-in user. A request whose `Origin` isn't the page's own now gets `403` (`forbidden` for HTTP). Requests with no `Origin`, such as servers, scripts and tests, still pass. Serving the app from another origin than the API, or behind a proxy that rewrites `Host`? List the origins with `createPraxem({ allowedOrigins })`, or pass `'*'` to turn the check off. `originAllowed` is exported for hosts that check upgrades themselves.
- fe7ffda: A store implements only the writes it supports. `get` and `list` are required; `create`, `update` and `delete` are optional. A read-only or append-only store no longer has to implement writes just to throw, and the bound store keeps exactly the methods it has, so calling a missing one doesn't compile. Stores with every write type as before, including calls that pass explicit type arguments to `resourceStore`. New exports: `ServedStore`, `ResourceStoreOptions` and `BoundMarker`. `StoreRecord` is now `Record<string, ServedStore<any>>`.
- 33174ba: Noda is now Praxem, in code as well as on npm. Every `Noda` name in the public API becomes `Praxem`: `createNoda` → `createPraxem`, `Noda` → `Praxem`, `NodaProvider` → `PraxemProvider`, `useNodaClient` → `usePraxemClient`, `createNodaHooks` → `createPraxemHooks`, `nodaStart` → `praxemStart`, `nodaSockets` → `praxemSockets`, `nodaExpress` → `praxemExpress`, `NodaModule` → `PraxemModule`, `nodaOutbox` → `praxemOutbox`, `NODA_OUTBOX_MODEL` → `PRAXEM_OUTBOX_MODEL`, and the matching option and type names. The `noda` option on `@praxem/vite` and `@praxem/nest` is now `praxem`.

  What 0.1.0 stored or emitted changes too: Redis keys move from `noda:{namespace}:` to `praxem:{namespace}:`, idempotency keys from `noda_…` to `praxem_…`, the Prisma model from `NodaOutbox` to `PraxemOutbox`, `ThreadView`'s CSS classes from `noda-*` to `praxem-*`, and the environment variable from `NODA_LOG_LEVEL` to `PRAXEM_LOG_LEVEL`.

- c9278c2: `serialTransactions(runner)` runs a database's transactions one at a time, for single-writer databases like SQLite. Under libSQL, parallel transactions fail with `SQLITE_BUSY`, and a busy timeout blocks the event loop. Past `maxQueued` waiting transactions (256 by default), a request is refused with a retryable `overloaded`. Nested `ctx.invoke` calls join their caller's transaction and never queue.
- 3597788: Actions can be server-only: `exposure: 'server'`. `createCaller`, `ctx.invoke`, jobs and lifecycle hooks can call them. A call over HTTP gets the same `404 not_found` as an action that doesn't exist, the client manifest leaves them out, a thread message can't name them in a command part, and `tools()` never offers them to a model. An action that takes input only the server can vouch for, such as a hash computed by an upload route, no longer has to re-check it. `InvokeOptions.remote` and `CanOptions.remote` mark a call as coming from the network; the transports set it.
- 357f455: Calling an action before Praxem has started, for example from the top of the module that creates the runtime, is refused with a new `unavailable` code. The message says to run boot work in `onStart`, which runs once storage is open. Against Redis, the call used to fail inside ioredis ("Stream isn't writeable") and take the dev server down. HTTP requests that arrive during startup get a retryable 503. Storage with nothing to connect, such as memory storage, is open from the start, so tests are unaffected.
- 0600d45: `runtime.app` keeps the type of the app it was built from. `Runtime`, `Praxem`, `RuntimeOptions` and `PraxemOptions` take the app as a type parameter, defaulting to `App<any>`, so existing annotations still compile. `createCaller(praxem.runtime, principal)` now infers the app's actions; before, `createCaller<typeof runtime.app>` gave `App<any>`, where every action was possibly undefined. A runtime typed only as `Runtime` still takes the app explicitly.

### Patch Changes

- f9d07b0: After a dev server restart, HTTP and sockets use the same, current runtime. Vite starts the new server before it closes the old one. The plugin used to attach sockets to the previous runtime, which the old server then closed: live updates stopped ("Connection is closed"), while HTTP moved to a fresh runtime. The plugin now closes the previous runtime before building the next. Pass `praxem` as a function so each restart builds from the edited code. A runtime passed directly is refused on restart with a message saying so.

  `createPraxem` also warns (`runtime.stale-app`), naming the missing actions, when it hands back a cached runtime built from an earlier version of the app, instead of letting those actions fail as a bare 500.

- f9bab1b: A `mount()` whose startup fails now rejects with the startup error, such as Redis refusing the connection, rather than `TypeError: detachMountedSignals is not a function`.
- Updated dependencies [5886f4b]
- Updated dependencies [33174ba]
- Updated dependencies [357f455]
  - @praxem/protocol@0.2.0

## 0.1.0

### Minor Changes

- 88eb05f: A resource whose records decide who may see others, such as a share, a grant or a membership, can
  be declared `grantsAccess`. An action that writes one re-checks live sockets. The re-check is
  recorded with the change, in the same transaction on a transactional outbox, so a revoked grant and
  the sockets relying on it are dropped together. A function narrows the re-check to whom the record
  concerns. A deletion, which carries no record, re-checks every socket. `ProjectionRecord.frame` can
  now carry the control message as well as a client frame.
- 42d4fad: Action guards, and a surface on every invocation.

  - **`guards`** on `defineApp`, `definePlugin` and each action: predicates `({ principal, invocation, action, plugin }) => boolean | Promise<boolean>`, checked app, then plugin, then action. `invoke` checks them before the input is validated and before a request key is claimed. Return `false` to refuse with `forbidden`, or throw a `RuntimeError` to refuse with your own message. Anything else a guard throws is concealed as `action_failed`. The app's and plugin's guards also cover `list` and `resolve`.
  - **`Principal` is meant to be widened** with declaration merging (`declare module '@praxem/core' { interface Principal { … } }`), so guards can read user kinds, roles and capabilities with their types checked.
  - **`runtime.can(principal, actionId, { surface })`** answers from the same guards without running anything.
  - **`InvocationMeta.surface`** is `'ui' | 'agent'`. `InvokeOptions.surface` sets it and defaults to `'ui'`. Tool calls run as `'agent'`, nested invocations inherit their caller's surface, and a scheduled job keeps the surface it was scheduled from (`Job.surface`).
  - **`runtime.projectExtensions(principal, { surface })`** publishes only the entries for actions, resources and plugins the caller can reach.
  - **Breaking:** `runtime.manifest(principal, { surface })` now takes the caller and resolves to only the actions their guards admit. `GET /actions` resolves the principal and serves the filtered list.
  - **Breaking:** `runtime.tools()` and `ctx.tools()` now return a promise and leave out tools the guards refuse to the `'agent'` surface. Change `tools: ctx.tools()` to `tools: await ctx.tools()`.

- 8fbb036: A process past its capacity refuses work deliberately instead of slowing down for everyone.

  - **HTTP:** `createHttpHandler({ maxInFlight })` and `createNoda({ maxInFlight })` (default `DEFAULT_MAX_IN_FLIGHT`, 1,024). Past it, a request is answered at once with 503 `overloaded`, `retryable: true`, `retryAfterMs` and a `Retry-After` header, before its body is read or its principal resolved. `Infinity` turns it off.
  - **Sockets:** `SessionOptions.maxFramesInFlight` and `attachNodeSockets({ maxFramesInFlight })` (default 256 per connection). Past it, a frame is refused with an `overloaded` error naming it, and its topic when it has one, rather than queued.
  - **Why it matters:** an unbounded process accepts everything and slows until callers time out, and a timed-out mutation is one the caller cannot tell happened. A refusal is cheap, says when to come back, and leaves nothing ambiguous.

- 809f396: `runtime.announce(changes, { tx? })` tells watchers about changes no action wrote: a code path that
  hasn't moved to an action yet, a script, an import. Each change goes out as an invalidation, and
  with `tx` on a transactional outbox only if that write commits. `announcements(changes)` builds the
  same outbox records for a process that writes the database without running Noda, such as a
  collaboration server, to append in its own transaction.
- c07e715: `announcements` and `runtime.announce` take `{ revalidate: { orgId?, userId? } }`, which re-checks
  the live sockets it matches (`{}` matches every socket). A write that grants or revokes access
  outside any action records the re-check in its own transaction, just as an action writing a
  `grantsAccess` record does.
- 4f27368: A job or a nested call that writes into a thread now meets the same rules as a message. It is
  authorized by the thread's `participate` policy before its first event (creating the thread as its
  own principal if it is new), takes the thread's turn lease and carries it on every write, and stops
  if the lease is lost; a nested call into the thread its own turn holds carries that lease. Before,
  both wrote straight to the log: into another organization's thread, or while another process held
  the turn.

  Reading tightens to match. A thread with no definition is readable within its own organization, not
  by everyone, and a log with no thread record (which background writes used to leave) is readable by
  nobody. `turnLeaseMs` and `turnWaitMs` are now runtime options too.

- d44758e: A list can be sent the entries that joined and left, instead of being told to read again.

  - **`resourceStore(…, { mergeable(name) })`** marks lists whose membership is the same for everyone allowed to watch them. A create, move or delete on such a list produces a `collection.changed` frame carrying the records that joined and the refs that left, instead of `collection.invalidated`. Only use it for a scoped name whose `collections.canWatch` admits just the people who share it, because the frame carries the record to every watcher.
  - **The HTTP response** carries the same entries in its `changes`. The client that made the call updates its list from the action's return value, with no read.
  - **The client** (`NormalizedCache.mergeCollection`) appends entries through the version-guarded projection path and removes leavers. It reads again instead when a further page is unread or a read is already owed. It moves the list's revision, so a read that left before the change cannot put the old membership back.
  - **Fix:** a store's `update` now works out which lists a record left before writing it. A store that updates an object in place used to report no move, so the list a record left was never told.
  - **New in `@praxem/protocol`:** the `collection.changed` server frame and `CollectionEntryWire`.

- 6ff03f3: App-declared topics are authorized on join, and a topic nobody declared is refused.

  - **`defineTopic` takes `parse` and `access`.** `parse(topic)` is the inverse of `key`: the params a topic string names, or `undefined` when it is not this topic. A topic without params returns whether the string is its own. `access({ principal, params })` decides who may join, with the params already validated against the topic's schema.
  - **Breaking:** `canObserve` used to admit any topic that was not a thread. A topic that no definition claims is now refused, as is a claimed topic that declares no `access`. The server can still publish to any topic. A policy that throws a `forbidden` or `unauthorized` `RuntimeError` reads as a refusal; anything else it throws propagates as a fault.

- b6306a9: Extension host adapters. An `ExtensionHost` passed to `createNoda({ extensionHosts })` can now bind its extension's behaviour through hooks the runtime already has:

  - **`guards`** are checked before the app's on every invocation and discovery read, and also answer `can`, `tools`, `manifest` and `projectExtensions`. They can refuse a call, never admit one another guard refused.
  - **`middleware`** wraps inside the deployment's middleware and outside the app's.
  - **`onStart` / `onStop`** start after every plugin and stop before them, and roll back like any other hook.
  - **`roles`** limits those hooks to some process roles, so a watcher can run only where work is consumed.

  Hosts apply in extension-id order, whatever order they are listed in. `RuntimeOptions.guards` carries host guards for callers of `createRuntime`.

- ae4aace: Extension server halves: per-plugin server-only behaviour, kept apart from metadata.

  - `definePluginExtension({ server: serverBinding<T>() })` declares the type of an extension's server half. Only plugin-targeted extensions may declare one.
  - An attachment passes its own: `integration(payload, { server: (services) => T })`. The factory's parameter annotation joins the plugin's required services, so `defineApp` refuses an app that does not open them.
  - `binding.of(plugin, runtime)` builds it on first read and caches it per services object. It returns `undefined` for a plugin attached without one.
  - A server half is stored outside the payload entries, so `extension.get`, `projectExtensions` and serialization never see it.
  - `registerExtensions` is now generic rather than taking `ExtensionAttachment<any>[]`.

- dc2fc86: First published release. Actions, resources, threads and typed parts in `@praxem/core`; the wire contract in `@praxem/protocol`; a typed client with a normalized, version-guarded cache in `@praxem/client` and its React bindings in `@praxem/react`; Node socket handling in `@praxem/node-ws`; and Redis storage — thread log, backplane, outbox and idempotency claims — in `@praxem/redis`.
- e9172f0: `ctx.invoke` now runs the nested call in its caller's transaction, instead of opening its own. An
  invocation is one transaction however many actions it calls: a nested write rolls back with its
  caller, and its projections and jobs are delivered once, after the outer commit. On Prisma this
  also stops a nested call holding a second connection, which could deadlock against its caller.

  If a nested call fails, its caller's invocation fails too, even when the caller catches the error.
  Its partial writes are in the shared transaction and cannot be undone on their own.

- d9d0e8e: A long thread is replayed a page at a time.

  - **`ThreadStore.readFrom(threadId, cursor?, limit?)`** takes a limit. A store that ignores it is slower, not wrong: the replay asks again from the last cursor until a page comes back short. The memory and Redis stores honour it (`XRANGE … COUNT`).
  - **The session replays in pages of 1,000**, yielding between pages and stopping if the socket closes. Reading a thread whole held all of it for every join: a 100,000-event thread was about 99 MB of peak heap per joiner on Redis, now about 53 MB, with no page held after it is sent.
  - **The memory store finds a cursor by binary search** rather than filtering the whole log, so paging does not make a replay quadratic.

- d181d24: A resource can be declared `perViewer`: its `resolve` computes fields from who is asking, or leaves
  out what they may not see. Such a record is never broadcast. A change to it reaches watchers as
  `resource.invalidated`, and reaches the action's caller as an `invalidated` change. The action's
  output isn't lifted into the cache, and a list entry that would carry it becomes a list
  invalidation. Each client reads it again as itself. `WireChange` gains the `invalidated` kind, and
  the client marks the record stale when it sees one.
- f27e8d7: A plugin can declare `version` (a whole number, default 1). Every job records the version of its
  action's plugin as `pluginVersion`. A process running an older version refuses such a job with a
  retryable `conflict` and `retryAfterMs`, instead of reading work it predates, so after a rollback or
  during a rolling deploy the job waits for a process that understands it. A job recorded before
  versions existed counts as version 1.
- 52a6d90: Options per runner. An app declares each runner's own options in `RunnerOptions`, under the name it
  has in `runners`. `ctx.schedule` then takes them only with that runner named:
  `{ runner: 'background', priority: 1 }` type-checks, and `{ runner: 'durable', priority: 1 }`,
  `{ priority: 1 }` or an undeclared runner name don't. A driver reads its own options typed with
  `defineRunner<Value, RunnerOptionsOf<'background'>>`. `JobOptions` remains for options every runner
  accepts. While no `RunnerOptions` are declared, nothing changes.
- dfc71bb: A job an action schedules with `ctx.schedule` is queued only once the action commits, and dropped if
  it rolls back. Previously a failed commit left the job queued for state that never existed. The id
  `ctx.schedule` returns inside an action is now the job's key: the caller's `key`, or one derived
  from the request, the same on every retry of it. A queue failure after the commit is logged as
  `schedule.enqueue-failed` rather than failing a call whose writes landed.
- a060313: `createCaller<App>(runtime, principal, { surface? })` lets server code call actions with the same
  tree a client has: `caller.actions.notes.create(input)`, or `caller.actions['notes.create']`, typed
  by the app. It's for code that isn't an action, such as a socket gateway, a queue processor or an
  agent's tools. Each call meets the same guards, validation and transaction as any other, and
  `surface: 'agent'` applies agent-only guards.

  Fixed in the client: awaiting a plugin's node, `await client.actions.notes`, called `notes.then` as
  an action and never settled. The client's action tree is now built without a type assertion.

- ea5c114: Live sockets can be re-checked after access changes.

  - **`Session.revalidate(principal?)`** re-runs the join check for every topic a socket holds, optionally as an updated identity. It waits for joins still in flight first. Each topic now refused is unsubscribed and the client is sent a `forbidden` error naming it. A check that cannot answer refuses.
  - **`attachNodeSockets({ validateSession, revalidateEveryMs })`**: the host's policy, asked on a timer (default one minute) and on demand. `false` ends the socket (4401) after telling the client. A principal carries on as that identity. `true` carries on. `adapter.revalidate({ orgId?, userId? })` re-checks this process's matching sockets.
  - **`runtime.revalidateSessions({ orgId?, userId? })`** broadcasts a `sessions.revalidate` control message, so every process re-checks its matching sockets.
  - **`@praxem/client`** forgets what it held for a topic it is refused: the record (without a tombstone, so it can return if access does), the list (back to unread) or the thread.
  - **Breaking:** `TopicScheme` gains `sessionControl()`. `ControlMessage` gains `sessions.revalidate`. `isControlMessage` and `isClientBound` are the one place that decides what a session may forward, replacing a check that only knew `thread.cancel`.

- 9e98593: A write between a read and a subscription is no longer missed.

  - **A resource join sends the record's current value** (`resource.updated`, read as the joiner) before `topic.ready`, inside the same buffered boundary threads use. A write that landed after the client's HTTP read and before its subscription now arrives, instead of being missed until the next change. The client's version guard orders it against live frames that raced the join.
  - **A list read waits for its topic's join to be acknowledged** when a join is in flight: subscribe, then read. It proceeds as soon as the join is acknowledged, refused, or its socket closes, and in any case within three seconds. With no join in flight it does not wait at all.
  - `TopicManager.whenJoined(topic)` and `settle(topic?)` are new.

- 77fa0d5: Resource and collection topics are authorized on join, as thread topics already were.

  - **Resource topics:** a socket may join `resource/<type>/<id>` only if `runtime.resolve` would return that record to it. That covers the plugin's and app's guards, middleware, the store's scoping and `canRead`. Unknown or missing records, and types without `resolve`, are refused.
  - **Collection topics:** a socket may join `collection/<name>` only if a resource type owns the name (`${type}.list`, or `collections.owns(name)`), that type's guards admit a `list`, and `collections.canWatch` agrees for a name it declared. A name no resource owns is refused.
  - **`canRead(entity, ctx)`** on a resource is new. It filters `list` and `resolve` results as well as topic joins, so HTTP and realtime give the same answer.
  - **Breaking:** a client watching a collection whose name no resource owns is now refused. Declare it with `collections: { owns }` on the resource whose store invalidates it. Records of a type without `resolve` can no longer be watched.
  - **Breaking:** `TopicScheme` gains `resourceOf(topic)` and `collectionOf(topic)`. A custom scheme must implement both, so that joins can be classified.
  - App-declared topics are not covered yet; see `TODO.md`.

- bc3eec9: The outbox can join the invocation's transaction. `Outbox.append(records, tx)` takes the handle,
  and an outbox that declares `transactional: true` writes inside it, so an action's projections and
  the jobs it scheduled commit with its writes and roll back with them. The dispatcher (the projection
  worker) now hands job records to their runners under the key they were scheduled with, so a job
  enqueued twice after a crash is one job. Outboxes that cannot join (memory, Redis) keep the previous
  behaviour: intent recorded after the fact, jobs queued after the commit.

  New: `OutboxRecord`, `JobRecord`, `isJobRecord`, `parseOutboxRecord` for adapters, and
  `createMemoryTransactionalOutbox()` for tests and in-memory apps. The Redis outbox parses stored
  records with `parseOutboxRecord` instead of casting them.

- 455f8e6: Frames are checked on the wire, and every buffer has a ceiling.

  - **`@praxem/protocol`:** `decodeClientFrame` and `decodeServerFrame` now validate structure and return a typed frame instead of casting. They throw `FrameError` (`code: 'bad_request'`), whose message names the problem without echoing the input. Client frames are refused above `MAX_CLIENT_FRAME_BYTES` (1 MiB) before parsing, and their strings and part lists are length-bounded. `isClientFrame`, `isServerFrame`, `clientFrameProblem` and `serverFrameProblem` are exported.
  - **Breaking:** a new `ErrorCode`, `'overloaded'` (HTTP 503, retryable), for a peer that is not keeping up. Exhaustive switches over `ErrorCode` need a case for it.
  - **`@praxem/core`:** a session holds at most `maxHeldFrames` (default 10,000) live frames while a join replays. Past that, the join is refused with `overloaded` and `SessionOptions.overloaded` is called, so the transport can drop the connection.
  - **`@praxem/node-ws`:** `maxFrameBytes` (enforced as the socket's `maxPayload`, close 1009), `maxBufferedBytes` (default 8 MiB of unsent data before the client is dropped with 1013), and `maxHeldFrames`. A malformed frame is answered with `bad_request` and the reason, rather than reported as a server fault.
  - **`@praxem/client`:** `websocketTransport` drops a malformed server frame and reports it through `onError` instead of throwing in the socket's event handler. It also caps its outbound queue at `maxPendingFrames` (default 1,000): `send` throws once that many frames are waiting for the socket.

### Patch Changes

- 6bd14f6: Request keys are claimed under an unambiguous, versioned identity. The claim key joined org, user,
  action and request key with colons, so principals whose ids contain a colon could share a key (org
  `a:b` with user `c`, org `a` with user `b:c`), and a principal without a user shared one with a
  user named `-`; the second was handed the first's retained outcome. Outcomes retained under the old
  keys are not consulted after upgrading: a request retried across the upgrade runs again, and the
  old entries expire with the store's TTL.
- 13c1249: Delivering a burst of projections no longer holds the event loop, and draining a large backlog is no longer quadratic.

  - **The projection drain yields between passes.** Over the in-memory backplane, each pass resolves without awaiting real I/O, so back-to-back passes held the event loop while a burst fanned out: up to 2 s for 1,000 sockets. No timer, socket read or other request ran in that time. The drain now yields before each follow-up pass, and the worst block measured fell from 799 ms to 34 ms, and from 1,967 ms to 218 ms.
  - **The memory outbox's `pending(limit)` stops at the limit** instead of copying every record, so a backlog of n records no longer makes each pass O(n).

- aa82ce6: Documentation now says what Noda guarantees, and its stale claims are fixed.

  - A new **guarantees** page on the docs site lists each promise, its condition, and where it stops: invocations and transactions, request keys, projection and delivery, live views, authorization, external effects and overload. It is honest about the gaps. Projection intent is not atomic with the data, a Redis idempotency outcome can outlive a failed commit if the process dies, exactly-once external effects are never promised, and there is no producer backpressure or payload versioning yet.
  - The README said projection defaults to `on-commit`; it defaults to `on-success`. Its status listed authorization, the session contract, frame validation and optimistic writes as missing; all four exist. `docs/internals.md` said the same about the default and that there was no outbox. The `Outbox` comment claimed the Redis outbox commits with the domain write; it does not.
  - The getting-started example now runs as written, with an in-memory table in place of a declared one, and a test runs it through its own HTTP handler.
  - What happens to a queued job or a stored part after an incompatible schema change is now tested and documented.

- fe52323: Fixes found by load testing.

  - **Keyed invocations no longer slow down over a day.** The memory idempotency store scanned every claim on every `begin` to expire old ones, so each keyed call cost more than the last for the whole 24-hour TTL. That made the store 54% of CPU under load, and it blocked the event loop. Expiry now reads completions in order and stops at the first one still live. Keyed mutations went from 15.8k/s to 45.4k/s on memory storage.
  - **Projections are delivered promptly under concurrent writes.** A drain requested while another ran was dropped, so its records waited for the retry timer (one second by default), 100 per tick. A request made during a pass now runs another pass straight after, and a full batch goes again at once.
  - **A projection drain never crashes the process.** A failure reading the outbox or marking records delivered escaped as an unhandled rejection, which a Redis blip at the wrong moment, or shutting down, could turn into a crash. Both are now reported, and the records stay pending. `runtime.close()` waits for a pass in flight before storage closes. **Breaking for custom workers:** `ProjectionWorker.stop()` now returns a promise.

- e67366d: Optimistic updates. Pass `optimistic` to an action call — `client.actions.todos.complete(input, { optimistic })` or `useAction(...).run(input, { optimistic })` — with a function that predicts the action's effect on cached records: `view.update(type, id, (current) => next)` or `view.remove(type, id)`, typed by resource. The prediction is an overlay over the canonical record and is removed when the call settles, after the server's changes on success, so nothing flickers back. `cache.isOptimistic(ref)` says whether a record is showing a prediction. Optimistic creation is not supported.

  `definePlugin` keeps a plugin's literal id when it is written inline in `defineApp({ plugins: [...] })`; it was widened to `string`, which turned every action id into `${string}.key` and untyped `client.actions.<plugin>.<action>`.

- 3200d6e: Packages resolve correct type declarations for both `import` and `require` consumers, and export `./package.json`. A consumer emitting declarations can export their own `defineApp(...)` result (the store type is now the named `BoundResourceStore`). `@praxem/redis` takes `ioredis` 5 or 6 as a peer dependency and accepts either major's client; `redisOptions` no longer passes `replyMapping`, because the stores parse RESP2 replies.
- ffe9666: Typed plugin extensions. `definePluginExtension({ id, schema, targets?, public?, requiresHost? })` declares namespaced metadata that can be attached to a plugin, an action or a resource through their new `extensions` slot, validated against its Standard Schema (synchronously in `definePlugin`, or in `noda.start()` for an async schema), and read back typed with `extension.get(target)` / `extension.require(target)`. `projectExtensions(app, { include })` publishes only the fields each extension selects as `public`; `createNoda({ extensionHosts })` declares which `requiresHost` extensions a process can honour. Existing plugins are unaffected.
- 7c17088: Recovery after a failure reports what actually happened.

  - **A failed commit no longer leaves a successful outcome behind.** `complete` records an idempotency outcome inside the invocation's transaction. When the commit then failed, `release` refused to remove a completed claim, so a retry with the same request key returned success for work that had rolled back. `IdempotencyStore.release` now removes the attempt's claim whether or not it completed. The token check still stops a superseded attempt from touching a newer one. A custom store must follow the new contract. A store that joins the transaction has no remaining window; Redis keeps one if the process dies mid-failure (see `TODO.md`).
  - **Rejoining after an expired cursor keeps the replayed history.** The server sends the whole thread, then `topic.ready` with `resume: 'expired'`, and the client used to empty the thread on `ready`, discarding what it had just received. The client now records the events replayed since it sent the join and, on an expired `ready`, rebuilds the thread from them.
  - **Thread frames apply in arrival order.** A part whose schema validates asynchronously could land after a later text delta that appends to it, losing the delta, and `topic.ready` could be handled before the replay it ends. Frames for a thread are now applied through one queue, which a `reset` invalidates.

- db37972: An exception that is not a `RuntimeError` no longer reaches a client with its own text. It arrives as `action_failed` with the message `"<action id>" failed.` (or `internal`, outside an action), over HTTP, thread events and the socket alike, and the original is logged on the server as `invocation.failed`, `thread.turn-failed` or `http.unhandled`. A server-side caller of `runtime.invoke` still has it as `error.cause`.

  To show a client a message, throw one of `errors.*` (`errors.notFound('No such note')`) or a `RuntimeError`; those pass through unchanged. `toWireError(error)` is exported for hosts that serialize errors themselves.

- Updated dependencies [d44758e]
- Updated dependencies [dc2fc86]
- Updated dependencies [82caa0d]
- Updated dependencies [3200d6e]
- Updated dependencies [455f8e6]
  - @praxem/protocol@0.1.0
