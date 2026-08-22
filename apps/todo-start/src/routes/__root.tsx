import { HeadContent, Scripts, createRootRoute } from '@tanstack/react-router'
import { NodaProvider } from '@noda/react'
import { useState, type ReactNode } from 'react'
import { createTodoClient } from '../noda/client'
import appCss from '../styles.css?url'

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { title: 'TodoStack — built on Noda' },
    ],
    links: [{ rel: 'stylesheet', href: appCss }],
  }),
  shellComponent: RootDocument,
})

function RootDocument({ children }: { children: ReactNode }) {
  // One client per browser runtime — and therefore one socket, many topics.
  const [client] = useState(createTodoClient)

  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <NodaProvider client={client}>{children}</NodaProvider>
        <Scripts />
      </body>
    </html>
  )
}
