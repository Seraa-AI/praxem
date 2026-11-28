import { execSync } from 'node:child_process'

/**
 * Creates the tables these tests use, if they are missing. Not a reset: each
 * test empties the two tables it uses, so nothing destructive runs here.
 */
export default function setup() {
  execSync('npx prisma db push --config test/prisma.config.ts', { stdio: 'pipe' })
}
