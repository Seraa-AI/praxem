---
'@praxem/core': minor
---

`runtime.app` keeps the type of the app it was built from. `Runtime`, `Praxem`, `RuntimeOptions` and `PraxemOptions` take the app as a type parameter, defaulting to `App<any>`, so existing annotations still compile. `createCaller(praxem.runtime, principal)` now infers the app's actions; before, `createCaller<typeof runtime.app>` gave `App<any>`, where every action was possibly undefined. A runtime typed only as `Runtime` still takes the app explicitly.
