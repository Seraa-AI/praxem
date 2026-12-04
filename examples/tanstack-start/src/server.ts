import handler, { createServerEntry } from '@tanstack/react-start/server-entry'
import { nodaStart } from '@praxem/tanstack-start'
import { noda } from './server/noda'

// Opens the runtime, closes it on SIGTERM/SIGINT, and adds the srvx plugin
// that serves /_ai from the server running this build.
export default await nodaStart(noda, createServerEntry({ fetch: handler.fetch }))
