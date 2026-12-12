---
'@praxem/core': minor
'@praxem/prisma': minor
---

Jobs and cancels in a transactional outbox reach their runners from one process at a time. Every process drains the outbox, and two delivering the same records could hand a cancel over late, after the job armed behind it, and take that job back.

- The `Outbox` port has optional `lease(holder, ttlMs)` and `release(holder)`. The projection worker hands jobs and cancels over only while it holds the lease, renewing it once a third has passed, and gives it up when it stops. Projections still go from every process, at once: a process without the lease reads them with `pending(limit, { projectionsOnly: true })`, past the jobs it may not hand over.
- `prismaOutbox` keeps the lease in a `PraxemOutboxLease` row. An outbox without a lease delivers everything, as before; one that is not transactional (memory, Redis) never carries jobs, so it needs none.
- A job another process recorded waits for the holder's next pass: its next commit, or the outbox poll (`projectionRetryMs`, 1 s by default). After a crash, the next process takes over once the crashed one's lease lapses (30 s).

Breaking:

- `prismaOutbox` needs the `PraxemOutboxLease` model (in `PRAXEM_OUTBOX_MODEL`). Add it and migrate before upgrading.
- `PrismaOutboxClient` has a required `praxemOutboxLease` delegate.
- `Outbox.pending` takes an optional second argument. An outbox of your own that ignores it still works, but its projections can wait behind a batch of jobs for the lease holder.
