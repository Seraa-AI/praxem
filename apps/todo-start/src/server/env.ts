/**
 * Loads `.env` into `process.env`, once, before anything reads it.
 *
 * Prisma 6's client did this as a side effect of being constructed, which is
 * why nothing here had to. Prisma 7 does not, and Vite does not do it for the
 * server side either — so without this the dev server and the worker both come
 * up against a `DATABASE_URL` that is only set when a human remembered to
 * prefix the command.
 *
 * Imported for effect rather than called, because an entry point that forgets
 * to call it fails in a way that looks like missing configuration rather than a
 * missing line of code. `prisma.config.ts` imports it too, so the CLI and the
 * running application agree about where configuration comes from — a config
 * file alone would only have covered the CLI.
 *
 * `process.loadEnvFile` rather than `dotenv`: it is built in, it is the same
 * parser Node uses for `--env-file`, and it needs no dependency. It arrived in
 * Node 20.12, which is why `engines` asks for that rather than 20.
 */
try {
  process.loadEnvFile('.env')
} catch {
  // No `.env` is the normal case in a deployed process, where the variables
  // arrive from the environment itself. What they configure is checked where it
  // is used, with a message naming what to do about it.
}
