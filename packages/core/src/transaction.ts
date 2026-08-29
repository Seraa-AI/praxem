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
 * So the runtime asks the application to run the whole invocation inside its own
 * transaction. What that buys is worth stating exactly, because the obvious
 * reading is stronger than the truth:
 *
 * | Level                                            | Guaranteed when                     |
 * | ------------------------------------------------ | ----------------------------------- |
 * | Runtime advancement happens exactly once         | Always — the runtime's own promise  |
 * | The action's writes commit or roll back together | A runner is configured and the store joins it |
 * | The projection intent commits with them          | **Never** |
 * | The external effect happened exactly once        | Never. Noda cannot know             |
 *
 * The third row is the one this used to claim. It cannot hold: `Outbox.append`
 * takes no transaction handle, and neither `IdempotencyStore` implementation
 * uses the one its signature offers. An outbox on Redis and a store on Postgres
 * do not commit together, and no runner the application supplies can make them.
 *
 * The gap is observable today rather than only in a deployed system. With
 * `projection: 'on-commit'`, an action that writes and then throws publishes
 * projections for writes the runner rolled back, and the invalidation that
 * repairs them arrives behind. `on-commit` documents that trade; the point here
 * is that a transaction is not what prevents it, and never was.
 *
 * Moving the boundary from the database to the invocation is how this is
 * resolved. → `docs/ideas/noda-execution-journal.md`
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
