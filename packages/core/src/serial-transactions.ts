import { RuntimeError } from './runtime'
import type { TransactionRunner } from './transaction'

export interface SerialTransactionsOptions {
  /**
   * Transactions waiting for their turn before more are refused with
   * `overloaded`. Defaults to `DEFAULT_MAX_QUEUED_TRANSACTIONS`. A queue with
   * no bound turns a burst into requests that time out without knowing
   * whether they ran.
   */
  maxQueued?: number
}

/** See `SerialTransactionsOptions.maxQueued`. */
export const DEFAULT_MAX_QUEUED_TRANSACTIONS = 256

/** How long an overloaded caller is told to wait. */
const QUEUE_FULL_RETRY_MS = 1_000

/**
 * Run a database's transactions one at a time.
 *
 * For databases with a single writer, SQLite and libSQL above all. libSQL
 * opens each transaction on its own connection with `BEGIN IMMEDIATE`, so the
 * reads a page fires at once fail with `SQLITE_BUSY`, and a busy timeout is
 * worse: libSQL waits synchronously, blocking the event loop the lock's holder
 * needs in order to commit. SQLite takes one writer anyway, so queueing costs
 * nothing it wasn't already paying.
 *
 * A nested `ctx.invoke` from an action that holds a transaction joins it and
 * never queues. An
 * action that starts a new invocation instead, through `createCaller` or
 * `runtime.invoke`, waits behind its own transaction forever: inside an
 * action, call others with `ctx.invoke`.
 *
 * ```ts
 * createPraxem({ app, storage: { ...redis(url), transactions: serialTransactions(drizzleRunner(db)) } })
 * ```
 */
export function serialTransactions(
  runner: TransactionRunner,
  options: SerialTransactionsOptions = {},
): TransactionRunner {
  const maxQueued = options.maxQueued ?? DEFAULT_MAX_QUEUED_TRANSACTIONS
  let tail: Promise<unknown> = Promise.resolve()
  // Transactions not yet settled: the one running, and those behind it.
  let unsettled = 0

  return {
    run(work) {
      if (unsettled > maxQueued) {
        return Promise.reject(
          new RuntimeError(
            'overloaded',
            `${unsettled - 1} transactions are already waiting for the database.`,
            { retryAfterMs: QUEUE_FULL_RETRY_MS },
          ),
        )
      }
      unsettled++
      const turn = tail
        .then(() => runner.run(work))
        .finally(() => {
          unsettled--
        })
      // The next transaction waits for this one to settle, not to succeed.
      tail = turn.catch(() => undefined)
      return turn
    },
  }
}
