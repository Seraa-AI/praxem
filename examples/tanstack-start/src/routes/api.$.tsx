import { createFileRoute } from '@tanstack/react-router'
import { praxem } from '../server/praxem'

// Praxem's routes accept Start's `{ request }` as they are.
export const Route = createFileRoute('/api/$')({
  server: { handlers: { GET: praxem.routes.GET, POST: praxem.routes.POST } },
})
