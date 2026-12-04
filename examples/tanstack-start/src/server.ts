import handler, { createServerEntry } from '@tanstack/react-start/server-entry'
import { praxemStart } from '@praxem/tanstack-start'
import { praxem } from './server/praxem'

// Opens the runtime, closes it on SIGTERM/SIGINT, and adds the srvx plugin
// that serves /_ai from the server running this build.
export default await praxemStart(praxem, createServerEntry({ fetch: handler.fetch }))
