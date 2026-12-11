---
'@praxem/nest': patch
---

`PraxemModule.forRootAsync({ imports, inject, useFactory })` builds the runtime from the application's own providers, such as its database client or the keys it verifies tokens with. There is then one client for the whole application, and a test that overrides one of those providers changes the runtime with it. `forRoot` is unchanged.
