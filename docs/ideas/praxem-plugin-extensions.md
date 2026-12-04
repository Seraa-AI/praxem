# Typed plugin extensions

Status: steps 1–3 of the implementation sequence are built in `@praxem/core` ([extension.ts](../../packages/core/src/extension.ts)). Steps 4–6 are Seraa-side and not started. See [what was built](#what-was-built) for how the open decisions were settled.

## Purpose and scope

Let applications and extension packages attach typed metadata and server behavior to Praxem plugins, actions, and resources without adding application-specific fields to core. Seraa is the first consumer: its integration catalogue, connection rules, action exposure, and provider watchers should survive adoption of Praxem.

Seraa will use Praxem to replace its GraphQL application API incrementally. Chat and editors remain on their existing systems; migrating their protocols, persistence, or approval continuations is outside this work.

Praxem owns extension registration, validation, typed lookup, and controlled participation in existing runtime hooks. Seraa owns the meaning of integration metadata, OAuth, provider connections, resource selection, and approval rules.

## Current architecture

Praxem's [plugin contract](../../packages/core/src/plugin.ts) declares stores, resources, actions, parts, topics, threads, middleware, and lifecycle hooks. It has no general typed extension mechanism. Actions and resources likewise need an attachment point if extensions are to describe individual capabilities.

Seraa separates its integration definitions into serializable manifests and server implementations. Its common action service enforces surface exposure, approval, connection access, selected resource resolution, and input validation. Browser calls currently reach it through GraphQL; agent calls already reach it directly.

Relevant sibling-repository sources:

- [Integration definition and manifest](../../../seraa-ai/packages/integrations/src/runtime/manifest.ts)
- [Action contract and effects](../../../seraa-ai/packages/integrations/src/runtime/action.ts)
- [Common action execution service](../../../seraa-ai/apps/server/src/service/integrations/plugin-action.service.ts)
- [Agent discovery policy](../../../seraa-ai/apps/server/src/service/thread/service-builders/integration.ts)
- [Provider watchers and webhooks](../../../seraa-ai/packages/integrations/src/runtime/watch.ts)

## Proposed declaration and lookup

A package defines an extension once, with a stable namespaced ID, supported target, and metadata schema. Use Praxem's existing Standard Schema abstraction so core does not acquire a Zod dependency.

```ts
// Proposed API; IntegrationMetadataSchema is supplied by Seraa.
const integration = definePluginExtension({
  id: 'seraa.integration',
  schema: IntegrationMetadataSchema,
})

const googleCalendar = definePlugin({
  id: 'google-calendar',
  extensions: [
    integration({
      vendor: 'google',
      access: { kind: 'connection', provider: 'google' },
      workflow: [{ type: 'connection' }],
    }),
  ],
  actions: (action) => ({
    // Existing Praxem action declarations remain unchanged.
  }),
})

const metadata = integration.get(googleCalendar)
```

The declaration carries schema-inferred types. `get` returns the validated metadata or `undefined` when absent. A separate `require` accessor should fail with the extension ID and target identity. Preserve extension types through `definePlugin` and `defineApp`; callers should not cast `Record<string, unknown>`.

Use equivalent typed attachment mechanisms for actions and resources. Whether those are separate factories or one target-aware factory is an implementation choice; reject invalid targets at compile time and during runtime registration.

For Seraa, plugin metadata includes catalogue identity and connection setup. Action metadata includes UI/agent exposure, capability groups, custom tool names, resource-selection constraints, and the distinction between internal and external writes. Resource metadata can describe hierarchical browsing or picker presentation.

## Metadata and server behavior

Keep these two concerns structurally separate.

| Concern         | Declaration                 | Consumer                                                     |
| --------------- | --------------------------- | ------------------------------------------------------------ |
| Metadata        | Validated extension payload | Catalogue, UI, discovery, policy adapters                    |
| Server behavior | Typed server-only bindings  | Connection drivers, watchers, middleware, lifecycle adapters |

A schema-valid value is not automatically safe or suitable for the browser. Default to no public projection. An extension must explicitly select its public fields, and those results must be JSON-safe. Do not serialize a plugin object or recursively strip functions as a security mechanism.

Server bindings may contain executors, provider clients, and service dependencies. They must never enter a public manifest or browser import graph. Resolve dependencies through Praxem's existing services and composition facilities rather than opening hidden database or queue clients.

Keep the existing action manifest compatible. Expose an opt-in extension projection that the host can use to build a catalogue endpoint; authorization and action exposure still determine which metadata that caller may see.

## Behavior integration

An extension host adapter consumes declarations and bindings at app composition/startup. It should reuse existing middleware, context providers, services, and lifecycle hooks. Do not introduce a parallel execution engine or permit mutation of the assembled registry after startup.

An initial implementation should attach metadata and bind existing behavior. If generated actions or resources become necessary, expand and validate them before the app registry is finalized. They must receive the same uniqueness checks, validation, authorization, invocation, and projection handling as authored declarations.

A behavioral extension must declare that host support is required. Missing support fails startup with a useful diagnostic. Metadata-only extensions may be carried without a runtime consumer. The host must not silently ignore behavior on which authorization or correctness depends.

Specify deterministic adapter ordering and reject conflicting registrations. Do not let array order accidentally decide which authorization policy survives. Prefer adapters that contribute independent middleware over adapters that overwrite one another's fields.

## Registration invariants

1. Extension IDs are namespaced and stable. Treat the ID as runtime identity across package copies, rather than relying only on object identity.
2. Reject conflicting definitions for the same ID and duplicate attachments to one target in the first version. Avoid implicit merge semantics.
3. Validate payloads before serving requests. Standard Schema validation can be asynchronous; preserve synchronous declaration ergonomics and perform asynchronous validation during startup if necessary.
4. Report errors with plugin ID, action/resource identity where relevant, extension ID, and validation path.
5. Freeze or defensively copy validated metadata so declarations cannot change after registration.
6. Keep server bindings and public projections in separate types and runtime storage.
7. Extensions cannot grant authority merely by claiming a capability. Trusted host policy remains the authority.
8. No browser-controlled extension payload may choose actor identity, invocation surface, or approval status.

## Seraa integration adapter

Build a Seraa-owned extension package above Praxem, with browser-safe contracts and a separate server entry point.

The first adapter should preserve the existing integration manifest and delegate action execution to Seraa's common action service. Map `read` to Praxem's `read`; map both write effects to `mutate`, retaining the original distinction as metadata.

Preserve the existing discovery rules: offered plugins, usable connections, explicit agent exposure, capability groups, selected-resource requirements, and unattended restrictions. Praxem's current `runtime.tools()` includes all actions when no filter is supplied, so the adapter must supply the discovery policy explicitly. Discovery filtering does not replace execution authorization.

Keep Seraa's approval orchestration around action invocation. This work does not add a paused Action state or migrate chat approval flows. Likewise, OAuth routes and webhook receivers remain host routes; extensions describe and bind their behavior without making provider-specific HTTP routing a core primitive.

## Implementation sequence

1. Add extension definition, attachment, and lookup types in core, plus plugin/action/resource declaration slots. Preserve compatibility for declarations without extensions.
2. Add registry validation and typed retrieval through the composed app. Establish async validation and startup failure behavior.
3. Add explicit public projection with server-binding isolation. Keep existing manifest consumers working.
4. Implement one Seraa metadata extension and prove catalogue rendering and action exposure can consume it.
5. Add the smallest host adapter mechanism required to bind Seraa's existing services through existing runtime hooks.
6. Prove a complete integrations screen using Praxem reads/actions with existing Seraa services underneath. Extend to other GraphQL domains only after the pattern holds.

Do not expand this into a dynamic plugin marketplace, runtime hot-loading system, dependency solver, or general event bus in the first implementation.

## Acceptance checks

- Type tests reject wrong metadata, unsupported targets, and incompatible bindings; inferred types survive `defineApp`.
- Existing plugins without extensions compile and behave unchanged.
- Registration rejects duplicate/conflicting IDs, invalid payloads, and missing required host support before requests are accepted.
- Public projections contain only selected JSON-safe fields; server bindings cannot be reached through the client contract.
- Unknown metadata-only extensions remain retrievable without changing execution behavior.
- Seraa catalogue and action metadata round-trip without losing exposure, effect, workflow, or version information.
- UI and agent invocations reach the same authorized execution path; restricted or unapproved actions remain refused.
- Watcher adapters start and stop through managed lifecycle hooks without creating duplicate consumers.

## Remaining Praxem adoption prerequisites

Extensions preserve Seraa's domain contract; they do not by themselves make the runtime ready for production migration. Track these separately:

- Resource and collection subscription authorization, plus session expiry and revocation.
- Collision-safe resource identity and tenant-scoped cache/subscription behavior.
- A coherent snapshot-to-live-update boundary and reconnect recovery.
- Committed-change publication for existing services and background workers, including the transaction/outbox boundary.
- Client pagination, invalidation, error handling, and cache lifecycle for migrated screens.
- Validated wire frames, bounded buffering, backpressure, and safe public errors.
- Reproducible package releases and compatibility rules for persisted or queued contracts.

See [topic access](./praxem-topic-access-and-filtering.md), [auth](./auth-ideas.md), [projection boundaries](./projection-boundary.md), [client runtime](./praxem-client-runtime.md), and [contract restoration](./praxem-contract-restoration.md).

## What was built

`definePluginExtension({ id, schema, targets?, public?, requiresHost? })` returns a callable extension. Calling it with a payload produces an attachment for the `extensions` slot on `definePlugin`, `defineAction` (or a plugin's `action` factory) and `defineResource`. `extension.get(target)` and `extension.require(target)` read the validated, deep-frozen value back, typed by the schema's output.

How the open decisions were settled:

- **One target-aware factory.** `targets` defaults to `['plugin']`. A contravariant phantom on the attachment makes a wrong-target attachment a compile error. `definePlugin` rejects it again at runtime for callers that bypass the types. `get` and `require` only accept declarations of a supported kind.
- **Validation happens in `definePlugin`,** after action ids and resource types are assigned, so errors name the action or resource. Synchronous schemas throw there. An asynchronous schema leaves a pending entry. `praxem.start()` awaits it before storage or any hook opens, and only adds a tick when something is actually pending. Reading a pending entry throws with instructions. `validateExtensions(app)` exists for callers that drive `createRuntime` directly.
- **Identity is the id.** Ids must be namespaced (`a.b`). Payloads are stored on the declaration under `Symbol.for('praxem.extensions')`, so a second copy of the defining package, or of core, reads the same entries. `defineApp` refuses two distinct definitions sharing an id.
- **Host support** is declared on the process: `createPraxem({ extensionHosts: [{ extension }] })`. An attached `requiresHost` extension without a host fails construction. Two hosts for one extension are refused. `ExtensionHost` currently carries only `extension`. Step 5 adapters extend that object.
- **Public projection** is `projectExtensions(app, { include? })`. It includes only extensions with a `public` selector, checks each result is JSON-safe (refusing it, never coercing), and leaves `runtime.manifest()` unchanged. The `include` callback is where the host applies its caller's authorization.
- **Host adapters (step 5)** extend `ExtensionHost` with `guards`, `middleware`, `onStart`/`onStop` and `roles`. Guards are checked before the app's and can only refuse. Middleware sits inside the deployment's and outside the app's. Hooks start after every plugin and stop before them, and `roles` keeps a watcher to the consuming processes. Hosts apply in extension-id order, so listing order decides nothing. Tests: [extension-host.test.ts](../../packages/core/src/extension-host.test.ts).
- **Server bindings** are a plugin-level slot apart from metadata. An extension declares `server: serverBinding<T>()`, and each attachment may pass `{ server: (services) => T }`. The factory's parameter annotation adds to the plugin's required services, the way `store` does. The binding holds it outside the payload entries, so `get` and projections cannot reach it. `binding.of(plugin, runtime)` builds it on first read and caches it per services object. Seraa's `PluginImplementation` fields (connection driver, watcher, webhook, trigger validators, `assessChanges`) live here, read by a host adapter. Tests: [extension-server.test.ts](../../packages/core/src/extension-server.test.ts) and [extension-server.test-d.ts](../../packages/core/src/extension-server.test-d.ts).
- **Not built yet:** extension contract versions. Also, `runtime.projectExtensions` publishes a plugin's entry only when the caller can reach one of its actions or resources, so a plugin that declares neither never appears.

Tests: [extension.test.ts](../../packages/core/src/extension.test.ts) and [extension.test-d.ts](../../packages/core/src/extension.test-d.ts).

## Decisions to settle during implementation

- Separate extension factories per target, or a single target-aware factory?
- How are required behavioral adapters declared and checked against process roles?
- Where does asynchronous extension validation sit in the startup lifecycle?
- How are extension contract versions represented when payloads are persisted or sent to clients?

Prefer the smallest implementation that supports Seraa's metadata and existing service bindings. Add broader extension powers only when a concrete consumer needs them.
