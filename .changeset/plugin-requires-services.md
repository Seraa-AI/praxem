---
'@praxem/core': minor
---

Plugins can use the host's services, such as PostHog or S3, through `requires` and `ctx.services`, and an app can give one plugin its own with `bind`.

- `requires: { analytics: service<Analytics>() }` on `definePlugin` names each service a plugin uses by the interface it needs, not the vendor client that provides it.
- `ctx.services.analytics` holds that service, already opened. It's there in actions built through the plugin's `actions` factory, its resources' `list` and `resolve`, and its middleware, however the action runs: called, scheduled or on an event. It holds only what the plugin declared, and is absent when the plugin requires nothing.
- `defineApp` needs a service under each required key whose value fits the interface. A missing or mismatched service is a compile error. For a plugin the compiler can't see, such as one typed `AnyPlugin`, a missing service is refused when `defineApp` runs.
- `defineApp({ bind: { billing: { files: receipts } } })` gives one plugin its own service in place of the app's, by plugin id and required key. A bound service must fit the plugin's interface. When every plugin requiring a key is bound, the app needs no default for it. Binding a plugin that isn't installed, or a key it doesn't require, is a compile error, and is refused again when `defineApp` runs. Bound services open and close with the app's, once per instance.
- A store's `(services) => …` parameter is still checked as before, and `bind` doesn't reach it. A plugin can use both.
- New exports: `service`, `ServiceRequirement`, `RequirementRecord`, `ServiceValues`, `PluginFacilities`, `ServiceBindings`.

Breaking:

- `Plugin` has a required `requires`, and `App` a required `bind`, so code that builds either by hand needs one (`{}` will do).
- `Plugin` has a tenth type parameter, `Needs`, and `AnyPlugin` passes `any` for it. Code that matches `Plugin<…>` by position may need updating, and a value typed as plain `Plugin` no longer accepts a plugin that uses `requires`: type it `AnyPlugin` to accept any plugin.
