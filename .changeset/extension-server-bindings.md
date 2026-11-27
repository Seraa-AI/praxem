---
'@noda/core': minor
---

Extension server halves: per-plugin server-only behaviour, kept apart from metadata.

- `definePluginExtension({ server: serverBinding<T>() })` declares the type of an extension's server half. Only plugin-targeted extensions may declare one.
- An attachment passes its own: `integration(payload, { server: (services) => T })`. The factory's parameter annotation joins the plugin's required services, so `defineApp` refuses an app that does not open them.
- `binding.of(plugin, runtime)` builds it on first read and caches it per services object. It returns `undefined` for a plugin attached without one.
- A server half is stored outside the payload entries, so `extension.get`, `projectExtensions` and serialization never see it.
- `registerExtensions` is now generic rather than taking `ExtensionAttachment<any>[]`.
