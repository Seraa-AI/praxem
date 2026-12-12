/**
 * The boundary an invocation commits at.
 *
 * Without one, a tracked store writes through to the database as the action
 * runs and the ChangeSet only records what to tell people afterwards. An action
 * that writes and then throws therefore leaves canonical state changed and
 * publishes nothing: a read returns one answer, every subscriber holds another,
 * and only an unrelated later mutation reconciles them.
 *
 * Staging writes in memory instead is a half-measure. It breaks read-your-writes
 * inside an action — a step that updates a record and then reads it back would
 * see the old one — and it still cannot make the projection intent atomic with
 * the data, which is the other half of the problem.
 *
 * So, by default, the runtime asks the application to run the whole invocation
 * inside its own transaction (an action with `transaction: false` opts out). What that buys is worth stating exactly, because the obvious
 * reading is stronger than the truth:
 *
 * | Guarantee | Condition |
 * | --- | --- |
 * | One live claimant for a request key | The idempotency lease remains valid |
 * | One accepted outcome for the current claim | The idempotency store fences completion by token |
 * | The action's writes commit or roll back together | A transaction runner is configured and every store joins it |
 * | The accepted outcome commits with those writes | The idempotency store joins that same transaction |
 * | Projection intent and scheduled jobs commit with them | The outbox is `transactional` and writes in the same database |
 * | An external effect happens exactly once | Never. Praxem cannot know |
 *
 * `Outbox.append` takes the transaction handle, and an outbox that writes in
 * the same database as the data (Postgres, through `@praxem/prisma`) makes the
 * intent atomic with it. An outbox on Redis and a store on Postgres still do
 * not commit together, and no runner the application supplies can make them:
 * with those, intent is recorded after the commit, best effort.
 *
 * The gap is observable today rather than only in a deployed system. With
 * `projection: 'on-commit'`, an action that writes and then throws publishes
 * projections for writes the runner rolled back, and the invalidation that
 * repairs them arrives behind. `on-commit` documents that trade; the point here
 * is that a transaction is not what prevents it, and never was.
 *
 * The execution journal proposal gives runtime attempts a durable, fenced
 * history. It does not manufacture atomicity between independent databases;
 * publication and domain-state reconciliation remain explicit requirements.
 * → `docs/ideas/praxem-execution-journal.md`
 */
export interface TransactionRunner {
  /**
   * Run `work` atomically. The handle is opaque to the runtime and meaningful
   * only to the store implementation that created it — a Postgres client, a
   * Drizzle transaction, a snapshot token.
   *
   * Rejecting must roll back. Returning must have committed.
   */
  run<T>(work: (tx: TransactionHandle) => Promise<T>): Promise<T>
}

/**
 * Whatever the application's data layer needs to scope writes to one
 * transaction. The runtime never inspects it; it only carries it from the
 * runner to the store factory.
 */
export type TransactionHandle = unknown

/**
 * Runs work with no transaction at all.
 *
 * The honest default for an app that has not supplied one: writes land as they
 * happen and a failure leaves them there. It exists so a runtime without a data
 * layer still works, and it is the reason `createRuntime` warns when it is what
 * you get — an invocation that cannot roll back is a correctness limit worth
 * knowing about rather than discovering.
 */
export const noTransactions: TransactionRunner = {
  run: (work) => work(undefined),
}

/**
 * A transaction over in-memory state, for demos and tests.
 *
 * `snapshot` captures whatever the store owns; `restore` puts it back. That is
 * enough to make rollback real without pretending to be a database, and enough
 * for the reference app to have the same commit semantics as a deployed one.
 */
export function createMemoryTransactionRunner(hooks: {
  snapshot: () => unknown
  restore: (snapshot: unknown) => void
}): TransactionRunner {
  return {
    async run(work) {
      const before = hooks.snapshot()
      try {
        return await work(undefined)
      } catch (error) {
        hooks.restore(before)
        throw error
      }
    },
  }
}
