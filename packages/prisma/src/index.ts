import {
  parseOutboxRecord,
  type Outbox,
  type OutboxRecord,
  type TransactionRunner,
} from '@praxem/core'

/**
 * The models to add to your Prisma schema. The outbox needs nothing else.
 *
 * `seq` orders delivery: every row written in one transaction shares its
 * `createdAt`, so time alone cannot. `id` is unique, so a retried request's
 * job is one row however often it is written, and so is a second plain
 * schedule of its key; a replacement is a row of its own.
 *
 * `PraxemOutboxLease` holds the one process that hands jobs and cancels to
 * their runners, so they reach the queue in the order they were recorded.
 */
export const PRAXEM_OUTBOX_MODEL = `model PraxemOutbox {
  seq       Int      @id @default(autoincrement())
  id        String   @unique
  kind      String
  payload   Json
  createdAt DateTime @default(now())
}

model PraxemOutboxLease {
  name      String   @id
  holder    String
  expiresAt DateTime
}`

/** A JSON value, as Prisma's `Json` column takes it. */
export type JsonInput =
  | string
  | number
  | boolean
  | { readonly [key: string]: JsonInput | null }
  | ReadonlyArray<JsonInput | null>

/**
 * The part of a Prisma client the outbox uses: the `PraxemOutbox` model's
 * delegate. Described rather than imported, so any generated client fits and
 * this package does not depend on yours.
 */
export interface PraxemOutboxDelegate {
  createMany(args: {
    data: Array<{ id: string; kind: string; payload: JsonInput }>
    skipDuplicates?: boolean
  }): PromiseLike<unknown>
  findMany(args: {
    where?: { kind: string }
    orderBy: { seq: 'asc' }
    take: number
  }): PromiseLike<Array<{ payload: unknown }>>
  deleteMany(args: { where: { id: { in: string[] } } }): PromiseLike<unknown>
}

/** The `PraxemOutboxLease` model's delegate, described as the outbox's is. */
export interface PraxemOutboxLeaseDelegate {
  createMany(args: {
    data: Array<{ name: string; holder: string; expiresAt: Date }>
    skipDuplicates?: boolean
  }): PromiseLike<{ count: number }>
  updateMany(args: {
    where: { name: string; OR: Array<{ holder: string } | { expiresAt: { lt: Date } }> }
    data: { holder: string; expiresAt: Date }
  }): PromiseLike<{ count: number }>
  deleteMany(args: { where: { name: string; holder: string } }): PromiseLike<unknown>
}

export interface PrismaOutboxClient {
  praxemOutbox: PraxemOutboxDelegate
  praxemOutboxLease: PraxemOutboxLeaseDelegate
}

export interface PrismaTransactionClient extends PrismaOutboxClient {
  $transaction<T>(
    work: (tx: PrismaOutboxClient) => Promise<T>,
    options?: { timeout?: number; maxWait?: number },
  ): Promise<T>
}

/**
 * One interactive transaction per invocation, by default.
 *
 * Every store the action uses reads the handle (`env.tx` in a store factory)
 * and writes through it, and so does `prismaOutbox`: the action's writes, its
 * projections and the jobs it scheduled commit together or not at all.
 *
 * The transaction holds a connection for as long as the action runs. An
 * action that waits on a model or a provider sets `transaction: false`: its
 * body holds none, and each call and write it makes commits on its own.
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
 * `storage.transactions`. A projection, a scheduled job or a cancel then
 * exists if and only if the action's writes committed, and the dispatcher
 * delivers it afterwards: a projection to the backplane from any process, a
 * job or cancel to its runner from the process holding the lease row, in the
 * order they were recorded.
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

    async pending(limit = 100, { projectionsOnly = false } = {}) {
      const rows = await prisma.praxemOutbox.findMany({
        ...(projectionsOnly ? { where: { kind: 'projection' } } : {}),
        orderBy: { seq: 'asc' },
        take: limit,
      })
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

    async lease(holder, ttlMs) {
      const now = new Date()
      const expiresAt = new Date(now.getTime() + ttlMs)
      // Renewed by its holder, or taken once it lapsed: one conditional update,
      // so two processes cannot both take it. Each process's clock sets the
      // expiry, so clocks must agree to well within the TTL.
      const taken = await prisma.praxemOutboxLease.updateMany({
        where: { name: DELIVERY_LEASE, OR: [{ holder }, { expiresAt: { lt: now } }] },
        data: { holder, expiresAt },
      })
      if (taken.count > 0) return true
      // No row yet, or another holder's that has not lapsed.
      const created = await prisma.praxemOutboxLease.createMany({
        data: [{ name: DELIVERY_LEASE, holder, expiresAt }],
        skipDuplicates: true,
      })
      return created.count > 0
    },

    async release(holder) {
      await prisma.praxemOutboxLease.deleteMany({ where: { name: DELIVERY_LEASE, holder } })
    },
  }
}

const DELIVERY_LEASE = 'delivery'

function isOutboxClient(value: unknown): value is Pick<PrismaOutboxClient, 'praxemOutbox'> {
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
