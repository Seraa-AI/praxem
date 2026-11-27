import { createFileRoute } from '@tanstack/react-router'
import { integrationRoute } from '../integrations/host'
import { principalFor } from '../server/principal'
import { noda } from '../server/runtime'

/**
 * Noda mounted as an ordinary server route.
 *
 * There is no bundler plugin involved: `noda` is a pair of functions taking a
 * `Request` and returning a `Response`, and this file is how *this* host
 * happens to reach them. The same object exports straight into a Next route
 * handler, and `noda.handler` drops into Hono or a Nest controller.
 */
export const Route = createFileRoute('/api/$')({
  server: {
    handlers: {
      // The OAuth round trip is a host route, as in Seraa; everything else is Noda's.
      GET: async ({ request }) =>
        (await integrationRoute(noda.runtime, request, principalFor(request))) ??
        noda.routes.GET(request),
      POST: ({ request }) => noda.routes.POST(request),
    },
  },
})
