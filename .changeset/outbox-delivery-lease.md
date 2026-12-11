---
'@praxem/core': minor
'@praxem/prisma': minor
'@praxem/redis': minor
---

Jobs and cancels reach their runners from one process at a time. Every process drains the outbox, and two delivering the same records could hand a cancel over late, after the job armed behind it, and take that job back.

- The `Outbox` port has optional `lease(holder, ttlMs)` and `release(holder)`. The projection worker hands jobs and cancels over only while it holds the lease, renewing it once a third has passed, and gives it up when it stops. Projections still go from every process, at once.
- `createRedisOutbox` keeps the lease in a key that expires; `prismaOutbox` in a `PraxemOutboxLease` row. An outbox without a lease, such as the memory one, delivers everything, as before.
- A job another process recorded waits for the holder's next pass: its next commit, or the outbox poll (`projectionRetryMs`, 1 s by default).

Breaking:

- `prismaOutbox` needs the `PraxemOutboxLease` model (in `PRAXEM_OUTBOX_MODEL`). Add it and migrate before upgrading.
- `PrismaOutboxClient` has a required `praxemOutboxLease` delegate.
