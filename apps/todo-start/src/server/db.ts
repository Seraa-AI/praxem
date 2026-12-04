import { defineService } from '@praxem/core'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../generated/prisma/client'

/**
 * The database, as a thing the application opens once and closes once.
 *
 * This is the gap `defineService` exists for. A store factory is called per
 * invocation, precisely so it can bind the principal — so opening a pool there
 * is a pool per request, and opening one at module scope is a pool nothing
 * closes. Neither is a place a connection can live.
 *
 */
export const db = defineService({
  name: 'prisma',
  kind: 'database',

  start: async () => {
    if (!process.env.DATABASE_URL) {
      throw new Error(
        'DATABASE_URL is not set. This application stores Todos in Postgres and has no ' +
          'in-memory fallback — a store that silently fell back would reproduce exactly the ' +
          'defect the storage switch was designed to refuse. Run `pnpm --filter docker dev` ' +
          'and set DATABASE_URL=postgres://noda:noda@127.0.0.1:34532/noda.',
      )
    }

    // Prisma 7 takes a driver adapter rather than owning the connection itself,
    // which is why the URL is here and not in the schema: the deployment says
    // where the database is, and the schema only says what shape it has.
    const client = new PrismaClient({
      adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
    })

    // Eagerly, so an unreachable database fails the boot instead of the first
    // request. A deploy that does not come up is visible; one that comes up
    // broken is not.
    await client.$connect()
    return client
  },

  stop: (client) => client.$disconnect(),
})

export type Db = typeof db
