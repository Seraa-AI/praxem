# @praxem/core

Actions, resources, threads, typed parts and realtime projection — the application around AI. Bring your own model stack; core never imports one.

```bash
pnpm add @praxem/core
```

Define plugins with `definePlugin`, compose them with `defineApp`, and serve them with `createPraxem`. The app's type is what `@praxem/client` infers every action and resource from.

See the [repository README](https://github.com/Seraa-AI/praxem#readme) for a complete example, and [docs/internals.md](https://github.com/Seraa-AI/praxem/blob/main/docs/internals.md) for how it works.

Apache-2.0.
