---
'@noda/core': patch
'@noda/protocol': patch
'@noda/client': patch
'@noda/react': patch
'@noda/node-ws': patch
'@noda/redis': patch
---

Packages resolve correct type declarations for both `import` and `require` consumers, and export `./package.json`. A consumer emitting declarations can export their own `defineApp(...)` result (the store type is now the named `BoundResourceStore`). `@noda/redis` takes `ioredis` 5 or 6 as a peer dependency and accepts either major's client; `redisOptions` no longer passes `replyMapping`, because the stores parse RESP2 replies.
