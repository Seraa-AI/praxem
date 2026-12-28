# @praxem/protocol

The wire contract between a Praxem runtime and its clients: frame types, the codec, error codes and their retry semantics. You rarely depend on it directly — `@praxem/core` and `@praxem/client` re-use it.

```bash
pnpm add @praxem/protocol
```

Values cross every boundary under one model: JSON plus `Date`, `bigint` and `undefined`. `valueCodec` encodes, decodes and canonicalizes them, and refuses anything else with the path to it. `@praxem/protocol/testing` holds the model as cases (`supportedValues`, `rejectedValues`, `hostilePayloads`), for an adapter that carries values to test against.

Apache-2.0. Part of [Praxem](https://github.com/Seraa-AI/praxem#readme).
