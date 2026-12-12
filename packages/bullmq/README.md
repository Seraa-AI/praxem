# @praxem/bullmq

BullMQ as a Praxem job runner: several queues, routed by action, declared by the plugins that own
them.

```sh
pnpm add @praxem/bullmq bullmq ioredis
```

```ts
import { bullmq, queue, queues } from '@praxem/bullmq'

// The app: one runner, the connection, the deployment's tuning.
defineApp({
  plugins: [todos, mail],
  runners: {
    background: bullmq({ connection: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' }),
  },
})

// A plugin: the queues its work runs on.
definePlugin({
  id: 'mail',
  extensions: [queues({ queues: { email: { concurrency: 2 }, digests: {} }, default: 'email' })],
  actions: (action) => ({
    send: action({ input, execute }),
    digest: action({ extensions: [queue('digests')], execute }),
  }),
})
```

`ctx.schedule(mail.send, input)` goes to `email` without the call site naming it. Each queue has its
own worker, concurrency, rate limit, retries and retention. Queues can have hooks (`completed`,
`failed`, `dead`, `stalled`) and named handlers for jobs that aren't actions, as Nest's
`@OnWorkerEvent` and `@Processor` do. A process can work only some queues with `consume`.

Praxem's keys become BullMQ job ids, encoded so BullMQ accepts them, and a job without a key gets
one. A replacement lands, or fails if the job it replaces is still running. A terminal refusal
fails the job on its first attempt, and a refusal with a known while is waited out without
spending one.

Full guide: [Job runners](https://github.com/Seraa-AI/praxem/blob/main/apps/docs/content/docs/jobs.mdx#bullmq).

Needs `bullmq` 6, `ioredis` 5 or 6, and Node 20.12 or later.
