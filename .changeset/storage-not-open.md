---
'@praxem/core': minor
'@praxem/protocol': minor
---

Calling an action before Praxem has started, for example from the top of the module that creates the runtime, is refused with a new `unavailable` code. The message says to run boot work in `onStart`, which runs once storage is open. Against Redis, the call used to fail inside ioredis ("Stream isn't writeable") and take the dev server down. HTTP requests that arrive during startup get a retryable 503. Storage with nothing to connect, such as memory storage, is open from the start, so tests are unaffected.
