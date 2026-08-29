import handler, { createServerEntry } from '@tanstack/react-start/server-entry'
import { noda } from './server/runtime'

// TanStack owns HTTP; Noda opens and closes the application mounted inside it.
export default await noda.mount(createServerEntry({ fetch: handler.fetch }))
