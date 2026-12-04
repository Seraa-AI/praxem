import handler, { createServerEntry } from '@tanstack/react-start/server-entry'
import { nodaStart } from '@praxem/tanstack-start'
import { noda } from './server/runtime'
import { webRole } from './server/role'

// TanStack owns HTTP; Noda opens and closes the application mounted inside it.
// The role is shared with the Vite plugin, which opens the same runtime — two
// entry points that disagreed would be refused, and the app could not run split.
// `nodaStart` rather than `noda.mount`: it also attaches the socket to the srvx
// server running this build, which a fetch-style entry cannot do on its own.
export default await nodaStart(noda, createServerEntry({ fetch: handler.fetch }), { role: webRole })
