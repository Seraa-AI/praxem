import { resourceStore, type ResourceStore, type StoreRecord } from './store'
import type { InferOut, StandardSchemaV1 } from './schema'
import { spreadIf } from './optional'
import type { StoreFactory } from './plugin'
import { createMemoryTransactionRunner } from './transaction'
import type { TransactionRunner } from './transaction'

/**
 * An in-memory resource store, with its own commit semantics.
 *
 * The point is what an app *does not* write. Persistence for a spike is a Map,
 * a counter, and five CRUD methods that every app writes identically — and
 * rollback on top, which is subtle enough that hand-rolling it per app is how
 * you get three subtly different answers. Both come from here, and the plugin
 * declares nothing beyond what makes its resource that resource.
 *
 * Swapping in a real database replaces this call and nothing above it: the
 * plugin, its actions, the runtime and the client are unchanged, because the
 * transaction arrives attached to the store rather than wired in separately.
 */

/** Every table handed out, so one runner can roll all of them back together. */
const tables: Array<Map<string, Map<string, unknown>>> = []

/**
 * The runner covering every memory store in the process.
 *
 * One runner rather than one per store, because a transaction that only covers
 * part of an invocation is not a transaction. An action touching two plugins'
 * stores rolls both back or neither.
 */
export const memoryTransactions: TransactionRunner = createMemoryTransactionRunner({
  snapshot: () =>
    tables.map(
      (table) => new Map([...table].map(([scope, rows]) => [scope, new Map(rows)] as const)),
    ),
  restore: (snapshot) => {
    const copies = snapshot as Array<Map<string, Map<string, unknown>>>
    copies.forEach((copy, index) => {
      const table = tables[index]
      if (!table) return
      table.clear()
      for (const [scope, rows] of copy) table.set(scope, new Map(rows))
    })
  },
})

export interface MemoryStoreOptions<S extends StandardSchemaV1, Entity, Query, Create> {
  /** The resource type these rows are, matching the resource declaration. */
  resourceType: string
  /**
   * The resource schema these rows must satisfy.
   *
   * The one relationship nothing used to enforce. `PluginDefinition` carries
   * stores and resources as independent type parameters, so a store returning
   * eight fields against a schema declaring ten compiled, shipped, and failed on
   * the client at validation — naming a type rather than the store that produced
   * it. Naming the schema here puts both halves at one inference site, where the
   * compiler can hold them together.
   *
   * The direction is the whole point, and only one way round is a bug. A row is
   * *meant* to be wider than its resource: embeddings, provider ids, lock
   * tokens, soft-delete flags, the column somebody added last week. The store
   * narrows, always. What must hold is that it is total over the resource — that
   * it can always produce every field the schema promises a client.
   */
  serves: S
  /** Property holding identity. Defaults to `id`. */
  key?: string
  /** Every collection an entity belongs to — see `resourceStore`. */
  collections?: (entity: Entity) => readonly string[]
  /** Build a stored row from create input. Ids and timestamps are supplied. */
  insert: (input: Create, meta: { id: string; now: string }) => Entity
  /** Narrow a list. Omitted means every row, oldest first. */
  matches?: (entity: Entity, query: Query) => boolean
  /** Order rows. Defaults to insertion order. */
  compare?: (a: Entity, b: Entity) => number
}

/**
 * A store factory carrying the transaction runner that makes it safe.
 *
 * `defineApp` reads the runner off the factory, so an app never wires one up —
 * which is the difference between a commit boundary being a property of the
 * framework and being a concept every developer has to hold.
 */
export type StoreFactoryWithTransactions<Stores extends StoreRecord> = StoreFactory<Stores> & {
  readonly transactions: TransactionRunner
}

export function memoryStore<
  S extends StandardSchemaV1,
  // Constrained rather than merely compared: a row narrower than the schema it
  // serves is rejected here, at the store, rather than on a client that can only
  // name the type that failed.
  Entity extends InferOut<S> & object,
  Query = unknown,
  Create = Partial<Entity>,
  const Name extends string = string,
>(
  name: Name,
  options: MemoryStoreOptions<S, Entity, Query, Create>,
  // The name stays a literal, so `ctx.store.todos` is a known property rather
  // than an index signature that might be undefined.
): StoreFactoryWithTransactions<
  Record<Name, ResourceStore<Entity, Query, Create, Partial<Entity>>>
> {
  // Scoped by organization, because a store that is not is a tenancy bug
  // waiting for its first second customer.
  const table = new Map<string, Map<string, unknown>>()
  tables.push(table)

  const key = options.key ?? 'id'
  let counter = 0

  const factory = ({ principal }: { principal: { orgId: string } }) => {
    const rows = table.get(principal.orgId) ?? new Map<string, unknown>()
    table.set(principal.orgId, rows)

    const impl: ResourceStore<Entity, Query, Create, Partial<Entity>> = {
      async get(id) {
        return (rows.get(id) as Entity | undefined) ?? null
      },
      async list(query) {
        const all = [...rows.values()] as Entity[]
        const ordered = options.compare ? [...all].sort(options.compare) : all
        return options.matches && query !== undefined
          ? ordered.filter((entity) => options.matches!(entity, query))
          : ordered
      },
      async create(input) {
        const entity = options.insert(input, {
          id: `${options.resourceType}_${++counter}`,
          now: new Date().toISOString(),
        })
        rows.set(String((entity as Record<string, unknown>)[key]), entity)
        return entity
      },
      async update(id, patch) {
        const current = rows.get(id) as Entity | undefined
        if (!current) throw new Error(`No ${options.resourceType} with id ${id}`)
        const next = {
          ...current,
          ...patch,
          [key]: id,
          updatedAt: new Date().toISOString(),
        } as Entity
        rows.set(id, next)
        return next
      },
      async delete(id) {
        if (!rows.delete(id)) throw new Error(`No ${options.resourceType} with id ${id}`)
      },
    }

    // Built rather than written as a literal: TypeScript cannot infer a literal
    // key from a computed property, so an object literal here would widen the
    // name to `string` and take `ctx.store.todos` with it.
    const stores: Partial<Record<Name, ResourceStore<Entity, Query, Create, Partial<Entity>>>> = {}
    stores[name] = resourceStore(options.resourceType, impl, {
      key,
      ...spreadIf('collections', options.collections),
    })

    return stores as Record<Name, ResourceStore<Entity, Query, Create, Partial<Entity>>>
  }

  return Object.assign(factory, { transactions: memoryTransactions })
}
