import { HeadContent, Scripts, createRootRoute } from '@tanstack/react-router'
import { PraxemProvider } from '@praxem/react'
import { useState, type ReactNode } from 'react'
import { createTodoClient } from '../praxem/client'
import { ChatPanel } from '../components/ChatPanel'
import { ThreadSelectionProvider } from '../components/ThreadSelection'
import appCss from '../styles.css?url'

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { title: 'TodoStack — built on Praxem' },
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
        <PraxemProvider client={client}>
          {/* The panel is app furniture, not page content: a run started on the
              list is still worth watching after navigating to its detail. */}
          <ThreadSelectionProvider>
            <div className="workspace">
              <div className="workspace-main">{children}</div>
              <ChatPanel />
            </div>
          </ThreadSelectionProvider>
        </PraxemProvider>
        <Scripts />
      </body>
    </html>
  )
}
