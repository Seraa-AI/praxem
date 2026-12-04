import { createPraxem, defineApp, inlineRunner, memoryStorage } from '@praxem/core'
import { createDeskDb, type DeskDb } from './db'
import { principalFor } from './directory'
import { createIncidentsPlugin } from './incidents'
import { createRemediationProvider, type RemediationProvider } from './provider'
import { createRemediationPlugin } from './remediation'

export interface DeskOptions {
  db?: DeskDb
  provider?: RemediationProvider
  approvalTtlMs?: number
}

/**
 * The composition root. Built by a function, not at module scope, so the
 * tests can each have their own database, clock and provider.
 */
export function createDeskApp(options: DeskOptions = {}) {
  const db = options.db ?? createDeskDb()
  const provider = options.provider ?? createRemediationProvider({ delayMs: 600 })
  const app = defineApp({
    plugins: [
      createIncidentsPlugin({ db }),
      createRemediationPlugin({
        db,
        provider,
        ...(options.approvalTtlMs === undefined ? {} : { approvalTtlMs: options.approvalTtlMs }),
      }),
    ],
    principal: principalFor,
    // In this process, on a timer. A deployment with a separate worker swaps
    // this for `@praxem/redis`'s runner; the actions do not change.
    runners: { background: inlineRunner() },
  })
  return { app, db, provider }
}

export type DeskApp = ReturnType<typeof createDeskApp>['app']

/**
 * In memory throughout: threads, projections and idempotency as well as the
 * data. Swap `memoryStorage()` for `redis(url)` from `@praxem/redis` and the runtime
 * spans processes; the tables in `db.ts` would need a database to follow it.
 */
export function createDesk(options: DeskOptions = {}) {
  const built = createDeskApp(options)
  const storage = memoryStorage()
  const praxem = createPraxem({ app: built.app, storage, prefix: '/api', singleton: false })
  return { ...built, storage, praxem }
}
