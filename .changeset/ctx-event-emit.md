---
'@praxem/core': minor
---

Plugins can say something happened, and other plugins can react: `ctx.event.emit` and `subscribe`.

- `defineEvent({ payload })` declares an event, listed on a plugin's `events` and named `${pluginId}.${key}`. An event without a payload is only its name.
- `ctx.event.emit(event, payload)` checks the payload against the event's schema, then schedules every subscribed action with it. Each reaction is a job, so it waits for the action to commit (recorded with its writes on a transactional outbox, even when the emit is not awaited), runs as the principal and surface that emitted it, and is keyed `<request>:event:<n>:<action>`, so a retried request with a request key emits the same jobs.
- `subscribe(event, action, options?)`, listed on a plugin's `on`, takes an Action or an `actionRef` contract. The payload must satisfy the action's input, checked at compile time. The options are `schedule`'s, a runner and its own options included, less `key`, `replace` and `threadId`.
- `runtime.emit(event, payload, { principal, key? })` emits from outside an action, such as a webhook. There is no transaction to wait for, so the reactions are queued at once, after every one of them has accepted the payload. With a `key`, each is queued under `${key}:event:${eventName}:${actionId}`, so a redelivered webhook is queued once. Reactions run on the `ui` surface, as `runtime.schedule`'s jobs do.
- `defineApp` refuses a subscription to an event whose plugin is not installed, to an action the app does not register (or another instance of it, or a contract declared again rather than imported), or of one action to one event twice. The runtime refuses to start when a subscription's runner cannot be found, by the rule every schedule meets. `emit` refuses an event that is not the app's.

Breaking:

- `RuntimeEnv` and `BaseContext` have a required `event`, so code that builds either by hand, such as a test fake, needs one.
- `App` and `Plugin` each have required `events` and `subscriptions`, and `PluginShape` (what `threads` and `on` receive) has required `events`, so code that builds any of them by hand needs them.
