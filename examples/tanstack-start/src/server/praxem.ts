import { createNotesApp, notesMcp } from '@praxem-examples/notes/server'
import { createPraxem, memoryStorage } from '@praxem/core'

/**
 * The runtime, shared by the API route, the server entry and the Vite plugin.
 *
 * In dev, Vite loads its config and Start's server bundle as separate module
 * graphs, so this file is evaluated twice. `createPraxem` keeps one runtime per
 * process (its `singleton`, on by default), so both get the same one: the
 * route that writes and the socket that delivers are the same runtime.
 */
export const praxem = createPraxem({
  app: createNotesApp(),
  storage: memoryStorage(),
  mcp: notesMcp(),
})
