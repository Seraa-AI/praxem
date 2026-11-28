import { createFileRoute } from '@tanstack/react-router'
import { noda } from '../server/noda'

// Noda's routes accept Start's `{ request }` as they are.
export const Route = createFileRoute('/api/$')({
  server: { handlers: { GET: noda.routes.GET, POST: noda.routes.POST } },
})
