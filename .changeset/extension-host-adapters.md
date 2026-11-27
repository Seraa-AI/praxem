---
'@noda/core': minor
---

Extension host adapters. An `ExtensionHost` passed to `createNoda({ extensionHosts })` can now bind its extension's behaviour through hooks the runtime already has:

- **`guards`** are checked before the app's on every invocation and discovery read, and also answer `can`, `tools`, `manifest` and `projectExtensions`. They can refuse a call, never admit one another guard refused.
- **`middleware`** wraps inside the deployment's middleware and outside the app's.
- **`onStart` / `onStop`** start after every plugin and stop before them, and roll back like any other hook.
- **`roles`** limits those hooks to some process roles, so a watcher can run only where work is consumed.

Hosts apply in extension-id order, whatever order they are listed in. `RuntimeOptions.guards` carries host guards for callers of `createRuntime`.
