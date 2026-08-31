import handler, { createServerEntry } from '@tanstack/react-start/server-entry'
import { noda } from './server/runtime'
import { webRole } from './server/role'

// TanStack owns HTTP; Noda opens and closes the application mounted inside it.
// The role is shared with the Vite plugin, which opens the same runtime — two
// entry points that disagreed would be refused, and the app could not run split.
export default await noda.mount(createServerEntry({ fetch: handler.fetch }), { role: webRole })
