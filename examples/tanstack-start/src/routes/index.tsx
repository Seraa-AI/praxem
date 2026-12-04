import { NotesRoot } from '@praxem-examples/notes/web'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/')({
  // The client opens a socket to the page's own host, so it is created in the
  // browser. Server rendering this page would build it where there is none.
  ssr: false,
  component: () => <NotesRoot host="TanStack Start" />,
})
