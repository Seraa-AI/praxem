---
'@noda/core': patch
---

Typed plugin extensions. `definePluginExtension({ id, schema, targets?, public?, requiresHost? })` declares namespaced metadata that can be attached to a plugin, an action or a resource through their new `extensions` slot, validated against its Standard Schema (synchronously in `definePlugin`, or in `noda.start()` for an async schema), and read back typed with `extension.get(target)` / `extension.require(target)`. `projectExtensions(app, { include })` publishes only the fields each extension selects as `public`; `createNoda({ extensionHosts })` declares which `requiresHost` extensions a process can honour. Existing plugins are unaffected.
