import { defineConfig } from 'prisma/config'

// A disposable database for these tests only: CI runs it as a service, and
// locally `docker run -p 54329:5432 -e POSTGRES_USER=noda -e POSTGRES_PASSWORD=noda
// -e POSTGRES_DB=noda_test postgres:17-alpine`.
export const TEST_DATABASE_URL =
  process.env.PRAXEM_TEST_DATABASE_URL ?? 'postgres://noda:noda@127.0.0.1:54329/noda_test'

export default defineConfig({
  schema: 'schema.prisma',
  datasource: { url: TEST_DATABASE_URL },
})
