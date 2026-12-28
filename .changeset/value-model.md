---
'@praxem/core': minor
'@praxem/protocol': minor
'@praxem/client': patch
'@praxem/react': patch
---

Values are checked against one value model wherever they cross into or out of an action: JSON plus `Date`, `bigint` and `undefined`. Action input and output, records a store write hands back, and the input of a scheduled job are checked on every call, local ones included, so a value fails in-process the way it would over the wire. `NaN`, `±Infinity`, an invalid `Date`, class instances, `Map`, `Set`, typed arrays, functions, symbols, cycles, nesting deeper than 128 (`MAX_DEPTH`), bigints longer than 1,000 digits (`MAX_BIGINT_DIGITS`), a `__proto__` key and a `constructor` holding a `prototype` are refused, with the path to the value: `Input to "billing.create": Unsupported value at invoice.total: Decimal instance`. A refused input or output is `validation_failed`; a refused record fails the action. The output check runs inside the transaction, so a refused mutation rolls back and its request key stays free for a retry. Calls between internal services are not checked, and nothing is copied: a local call still hands back the object the action returned.

Request-key fingerprints keep a `Date` apart from its ISO string, and a `bigint` apart from its digits. Plain JSON fingerprints exactly as before, so stored claims still match after the upgrade, and an `undefined` object member still counts as absent. Live-read keys in `@praxem/client` and `useRead` use the same canonical form, so one input written with its keys in two orders is one read.

`@praxem/protocol` exports the codec that later releases put on the wire and in storage: `valueCodec` (`encode`, `decode`, `canonicalize`), `assertValue` and `SerializationError`. `decode` holds what it receives to the same model before anything reads it, so a decoded value is safe to deep-merge, and keys from the other side appear in messages only quoted and cut short, never as raw text a log line could be forged from. No type can be registered, so a payload can never name code to run. `@praxem/protocol/testing` exports the value model as cases (`supportedValues`, `rejectedValues`, `sameValue`) for adapters to test against. The wire and stored formats are unchanged in this release.

Breaking: an action, store or job that used to pass a class instance through (a Prisma `Decimal`, a `Map`) relied on `JSON.stringify` quietly converting it, and is now refused. Convert it explicitly, such as `total.toString()` or `Object.fromEntries(map)`.
