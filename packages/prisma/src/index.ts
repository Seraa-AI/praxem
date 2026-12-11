import {
  parseOutboxRecord,
  type Outbox,
  type OutboxRecord,
  type TransactionRunner,
} from '@praxem/core'

/**
 * The model to add to your Prisma schema. The outbox needs nothing else.
 *
 * `seq` orders delivery: every row written in one transaction shares its
 * `createdAt`, so time alone cannot. `id` is unique, so a retried request's
 * job, whose id names its scheduling, is one row however often it is written,
 * while a second scheduling of the same key is a row of its own.
 */
export const PRAXEM_OUTBOX_MODEL = `model PraxemOutbox {
  seq       Int      @id @default(autoincrement())
  id        String   @unique
  kind      String
  payload   Json
  createdAt DateTime @default(now())
}`

/**
 * The part of a Prisma client the outbox uses: the `PraxemOutbox` model's
 * delegate. Described rather than imported, so any generated client fits and
 * this package does not depend on yours.
 */
/** A JSON value, as Prisma's `Json` column takes it. */
export type JsonInput =
  | string
  | number
  | boolean
  | { readonly [key: string]: JsonInput | null }
  | ReadonlyArray<JsonInput | null>

export interface PraxemOutboxDelegate {
  createMany(args: {
    data: Array<{ id: string; kind: string; payload: JsonInput }>
    skipDuplicates?: boolean
  }): PromiseLike<unknown>
  findMany(args: {
    orderBy: { seq: 'asc' }
    take: number
  }): PromiseLike<Array<{ payload: unknown }>>
  deleteMany(args: { where: { id: { in: string[] } } }): PromiseLike<unknown>
}

export interface PrismaOutboxClient {
  praxemOutbox: PraxemOutboxDelegate
}

export interface PrismaTransactionClient extends PrismaOutboxClient {
  $transaction<T>(
    work: (tx: PrismaOutboxClient) => Promise<T>,
    options?: { timeout?: number; maxWait?: number },
  ): Promise<T>
}

/**
 * One interactive transaction per invocation.
 *
 * Every store the action uses reads the handle (`env.tx` in a store factory)
 * and writes through it, and so does `prismaOutbox`: the action's writes, its
 * projections and the jobs it scheduled commit together or not at all.
 *
 * The transaction holds a connection for as long as the action runs. Keep
 * actions that wait on a model or a provider out of it: split them into short
 * actions that each commit.
 */
export function prismaTransactions(
  prisma: PrismaTransactionClient,
  options: { timeout?: number; maxWait?: number } = {},
): TransactionRunner {
  return {
    run: (work) => prisma.$transaction((tx) => work(tx), { timeout: 10_000, ...options }),
  }
}

/**
 * An outbox in your database, written in the invocation's transaction.
 *
 * Pass it as `storage.outbox` with `prismaTransactions` as
 * `storage.transactions`. A projection or a scheduled job then exists if and
 * only if the action's writes committed, and the dispatcher delivers it
 * afterwards: a projection to the backplane, a job to its runner under the
 * key it was scheduled with.
 */
export function prismaOutbox(prisma: PrismaOutboxClient): Outbox {
  return {
    transactional: true,

    async append(records: OutboxRecord[], tx?: unknown) {
      if (records.length === 0) return
      // The invocation's transaction when there is one, so the rows commit
      // with the data. Outside one (a direct call), the client itself.
      const db = isOutboxClient(tx) ? tx : prisma
      await db.praxemOutbox.createMany({
        data: records.map((record) => ({
          id: record.id,
          kind: record.kind ?? 'projection',
          payload: toJson(record),
        })),
        // A retried request writes its job again under the same id.
        skipDuplicates: true,
      })
    },

    async pending(limit = 100) {
      const rows = await prisma.praxemOutbox.findMany({ orderBy: { seq: 'asc' }, take: limit })
      // Checked, not cast: a row another version wrote, or a damaged one, is
      // skipped rather than handed to the dispatcher.
      return rows.flatMap((row) => {
        const record = parseOutboxRecord(row.payload)
        return record ? [record] : []
      })
    },

    async markDelivered(ids) {
      if (ids.length === 0) return
      // Deleted, as the memory and Redis outboxes do: delivered intent has no
      // further use, and a table that only grows is a slower `pending`.
      await prisma.praxemOutbox.deleteMany({ where: { id: { in: ids } } })
    },
  }
}

function isOutboxClient(value: unknown): value is PrismaOutboxClient {
  return (
    typeof value === 'object' &&
    value !== null &&
    'praxemOutbox' in value &&
    typeof value.praxemOutbox === 'object' &&
    value.praxemOutbox !== null &&
    'createMany' in value.praxemOutbox
  )
}

/**
 * A record as the JSON its column stores: plain objects, arrays and
 * primitives, with `undefined` members left out, as JSON.stringify would.
 * Walked rather than cast, so what is stored is what is read back.
 */
function toJson(value: object): JsonInput {
  const converted = jsonOf(value)
  if (converted === null || converted === undefined) {
    throw new Error('An outbox record must serialize to a JSON object')
  }
  return converted
}

function jsonOf(value: unknown): JsonInput | null | undefined {
  if (value === null) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (Array.isArray(value)) return value.map((item) => jsonOf(item) ?? null)
  if (typeof value === 'object') {
    const out: { [key: string]: JsonInput | null } = {}
    for (const [key, item] of Object.entries(value)) {
      const converted = jsonOf(item)
      if (converted !== undefined) out[key] = converted
    }
    return out
  }
  // Functions, symbols, bigints and undefined have no JSON form.
  return undefined
}
