import { defineConfig, env } from 'prisma/config'

// Prisma 7 no longer reads `.env` on its own. The same module the application
// imports, so the CLI and the running app cannot disagree about where
// configuration comes from.
import './src/server/env'

/**
 * Prisma 7 takes the connection string out of the schema.
 *
 * The schema describes shape; where the database actually is belongs to the
 * deployment, and keeping a `url` in a committed schema file always meant one
 * of the two lying. The client reads it through an adapter at runtime; this is
 * only how the CLI finds it for `db push` and migrations.
 */
export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    url: env('DATABASE_URL'),
  },
})
